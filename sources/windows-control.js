// IB uses AF_UNIX on Windows 11. Node's Windows socketPath means a named pipe,
// so use Windows' curl.exe with an explicit local socket and no user curl config.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const systemTool = name => win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);

// Mirror IB's user_key(): SHA-256 of the binary SID, truncated to 12 bytes.
// The identifier authority is big endian, each subauthority little endian.
export function sidKey(sid) {
  if (!/^S-1-\d+(?:-\d+){1,15}$/.test(sid)) throw new Error('Invalid Windows user SID.');
  const [, revision, authority, ...parts] = sid.split('-');
  const bytes = Buffer.alloc(8 + 4 * parts.length);
  bytes[0] = Number(revision);
  bytes[1] = parts.length;
  bytes.writeUIntBE(Number(authority), 2, 6);
  parts.forEach((value, i) => bytes.writeUInt32LE(Number(value), 8 + 4 * i));
  return createHash('sha256').update(bytes).digest('hex').slice(0, 24);
}

let userKey;
function currentKey() {
  if (!userKey) {
    const row = execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'],
      { windowsHide: true, encoding: 'utf8', timeout: 3000 });
    userKey = sidKey(row.match(/"(S-1-[\d-]+)"\s*$/)?.[1]);
  }
  return userKey;
}

export function windowsSocket(env, key = currentKey()) {
  const leaf = win32.join('IB-' + key, 'control.sock');
  if (env.ProgramData && /^[a-z]:[\\/]/i.test(env.ProgramData)) {
    const file = win32.join(env.ProgramData, leaf);
    if (Buffer.byteLength(file) < 108) return file;
  }
  return win32.join(env.SystemRoot || 'C:\\Windows', 'Temp', leaf);
}

export async function curlControl({ socketPath, path, body, timeoutMs, maxBytes, signal },
  executable = systemTool('curl.exe')) {
  const args = ['-q', '--silent', '--noproxy', '*', '--unix-socket', socketPath,
    '--max-time', String(timeoutMs / 1000), '--max-filesize', String(maxBytes), '--write-out', '%{http_code}'];
  if (body !== undefined) args.push('--header', 'Content-Type: application/json', '--data-raw', JSON.stringify(body));
  args.push('http://localhost' + path);
  const { stdout } = await run(executable, args, {
    windowsHide: true, timeout: timeoutMs, signal, maxBuffer: maxBytes + 3, encoding: 'buffer',
  });
  const status = Number(stdout.subarray(-3).toString());
  if (status < 200 || status >= 300) throw Object.assign(new Error('IB control request failed.'), { status });
  return JSON.parse(stdout.subarray(0, -3).toString());
}
