import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { controlSocketPath } from '../../sources/ib-catalog.js';
import { curlControl, sidKey, windowsSocket } from '../../sources/windows-control.js';

test('Windows uses the binary SID hash and IB socket path limits', () => {
  const key = sidKey('S-1-5-18');
  assert.equal(key, 'f53c7fa26c1476dc077249dc');
  assert.throws(() => sidKey('invalid'));
  assert.equal(windowsSocket({ ProgramData: 'D:\\Program Data' }, key),
    `D:\\Program Data\\IB-${key}\\control.sock`);
  assert.equal(windowsSocket({ ProgramData: 'D:\\' + 'x'.repeat(100), SystemRoot: 'E:\\Windows' }, key),
    `E:\\Windows\\Temp\\IB-${key}\\control.sock`);
  const env = { INFERENCE_BRAIN_SOCKET: 'D:\\IB\\control.sock' };
  assert.equal(controlSocketPath({ platform: 'win32', env }), env.INFERENCE_BRAIN_SOCKET);
});

test('macOS uses the per-user temporary socket unless overridden', () => {
  const options = { platform: 'darwin', uid: 501, env: {}, usable: () => false };
  assert.equal(controlSocketPath(options), '/tmp/inference-brain-501/control.sock');
  assert.equal(controlSocketPath({ ...options, configured: '/custom/ib' }), '/custom/ib');
});

test('Windows curl transport speaks HTTP over a real local socket', { skip: process.platform === 'win32' }, async t => {
  // Node can only host the AF_UNIX fixture on Unix.
  const dir = await mkdtemp(join(tmpdir(), 'ib curl-'));
  const socketPath = join(dir, 'control.sock');
  const server = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    if (req.url === '/missing') res.statusCode = 404;
    res.end(JSON.stringify({ method: req.method, body: payload ? JSON.parse(payload) : null }));
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await once(server.listen(socketPath), 'listening');
  const call = (path, options) => curlControl({ path, socketPath, maxBytes: 1024, timeoutMs: 2000, ...options }, 'curl');
  assert.deepEqual(await call('/models'), { method: 'GET', body: null });
  const body = { model: 'fixture-ü' };
  assert.deepEqual(await call('/switch', { body }), { method: 'POST', body });
  await assert.rejects(call('/missing'), { status: 404 });
  await assert.rejects(call('/models', { maxBytes: 4 }));
  await assert.rejects(call('/status', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
