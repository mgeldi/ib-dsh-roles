// The read side of source "ib" (design 3.2): three reads of Inference Brain's control socket and one
// pure normalizer that turns them into entries. Node built-ins and selection-id.js only, so the unit
// tests load it without the dsh bootstrap.
import http from 'node:http';
import { curlControl, windowsSocket } from './windows-control.js';
import { isAbsolute, posix } from 'node:path';
import { lstatSync } from 'node:fs';
import { formatSelectionId } from '../selection-id.js';
import { advertisedEfforts, effortKey, nativeEffortProbe } from './ib-efforts.js';

/** Sanitized failures are safe to render; causes remain host diagnostics only. */
export class IbError extends Error {
  /** @param {'aborted'|'connection-error'|'timeout'|'http-error'|'response-too-large'|'invalid-json'|'invalid-catalog'} code  `status`: the HTTP status of an 'http-error' */
  constructor(code, message, cause, status) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'IbError'; this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function immutable(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) immutable(item);
    Object.freeze(value);
  }
  return value;
}

// Match IB's per-user Unix runtime directory checks before using an implicit path.
function usableDirectory(dir, uid) {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o022) === 0;
  } catch { return false; }
}

export function controlSocketPath({ configured, env = process.env, uid = process.geteuid?.(),
  platform = process.platform, usable = usableDirectory } = {}) {
  if (configured) return configured;
  if (env.INFERENCE_BRAIN_SOCKET) return env.INFERENCE_BRAIN_SOCKET;
  if (platform === 'win32') return windowsSocket(env);
  for (const dir of [env.XDG_RUNTIME_DIR, `/run/user/${uid}`]) {
    if (!dir || !posix.isAbsolute(dir)) continue;
    const file = posix.join(dir, 'inference-brain', 'control.sock');
    if (Buffer.byteLength(file) < (platform === 'darwin' ? 104 : 108) && usable(dir, uid)) return file;
  }
  return `/tmp/inference-brain-${uid}/control.sock`;
}

// ---------------------------------------------------------------------------------------------
// Normalization

const invalid = () => { throw new IbError('invalid-catalog', 'Inference Brain returned an invalid model catalog.'); };
const text = value => typeof value === 'string' && value.trim() && value.length <= 1024 && !/[\u0000-\u001f]/u.test(value) ? value : undefined;
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
const slotsOf = () => ['orchestrator', 'implementer'];
const MIN_SPEED_TOKENS = 2000;   // a measured decode speed counts only with this many decoded tokens behind it
const LOADING = new Set(['starting', 'main_loop', 'restoring_cache']);
const WILDCARD = new Set(['', '0.0.0.0', '::', '[::]']);

/**
 * Current daemon schema: selectable AND proven local artifact. Remote refs report artifact_available:true
 * too, so the availability word is essential.
 */
export function isSelectableLocalModel(row) {
  return row.available === true && row.artifact_available === true && row.availability === 'available';
}

/** `http://<address>:<port>/v1` of the public port when it listens; undefined otherwise. A wildcard bind is reached on loopback. */
function gatewayBaseURL(gateway) {
  if (gateway?.listening !== true || typeof gateway.address !== 'string' || !Number.isInteger(gateway.port) || gateway.port < 1 || gateway.port > 65535) return undefined;
  let host = WILDCARD.has(gateway.address) ? '127.0.0.1' : gateway.address;
  if (!/^[A-Za-z0-9.:\-[\]]+$/.test(host)) return undefined;
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  try { return new URL(`http://${host}:${gateway.port}/v1`).href; } catch { return undefined; }
}

/** The facts of a row: `wire` is what the Entry carries, `input` is the route's input modalities and never reaches the wire. */
function factsOf(row, learned) {
  const efforts = learned[effortKey(row)];
  const history = row.performance_history?.history;
  const speedTps = history?.decode_tokens >= MIN_SPEED_TOKENS && Number.isFinite(history.decode_tps) ? Math.round(history.decode_tps) : 0;
  const context = positive(row.slot_context) ?? positive(row.context);
  const engine = text(row.engine_family) ?? text(row.backend_kind);
  const vision = typeof row.vision === 'boolean' ? row.vision : undefined;
  return {
    wire: {
      ...(context ? { context } : {}),
      ...(efforts?.length ? { efforts } : {}),
      ...(vision === undefined ? {} : { vision }),
      ...(speedTps > 0 ? { speedTps } : {}),
      ...(text(row.speed_tier) && row.speed_tier !== 'unknown' ? { speedTier: row.speed_tier } : {}),
      ...(engine ? { engine } : {}),
    },
    // The row's word when it has one; the capability list decides for an older daemon.
    input: (vision ?? (Array.isArray(row.capabilities) && row.capabilities.includes('vision'))) ? ['text', 'image'] : ['text'],
  };
}

function idOf(kind, name) {
  try { return formatSelectionId({ kind, name }); } catch { return undefined; }
}

/**
 * The three documents of one refresh to what the source needs. Pure; `status` and `gateway` may be
 * undefined (their reads are optional). Returns
 *   models  one item per selectable row, catalog order:  { entry, key, input }
 *   roles   one item per role, table order:               { entry, name, target }, target = the model item or null
 *   note    one line for the group header, undefined when /status is unknown
 *   baseURL the public port as /gateway states it, undefined when unknown
 * Every `entry` is a wire Entry (remote-spec.js) with only the allowlisted keys; `input` never reaches the wire.
 */
export function normalizeIb({ models: document, status, gateway, learned = {} } = {}) {
  if (!document || typeof document !== 'object' || !Array.isArray(document.models)) invalid();
  const rows = new Map();
  for (const row of document.models) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) invalid();
    const key = text(row.key);
    if (key === undefined || rows.has(key)) invalid();
    if (row.context != null && (!Number.isSafeInteger(row.context) || row.context < 0)) invalid();
    rows.set(key, row);
  }
  const table = document.roles ?? {};
  if (typeof table !== 'object' || Array.isArray(table)) invalid();
  for (const role of Object.values(table)) if (!role || typeof role !== 'object' || text(role.model) === undefined || (role.mode != null && typeof role.mode !== 'string')) invalid();

  const served = text(status?.model);
  const startup = status?.startup?.state;
  const holders = Array.isArray(status?.lease?.holders) ? status.lease.holders : [];
  const sleeping = status?.hibernation?.state === 'sleeping' ? text(status.hibernation.remembered_model) : undefined;
  const stateOf = key => key === served ? (startup === 'ready' ? 'loaded' : LOADING.has(startup) ? 'loading' : undefined) : key === sleeping ? 'sleeping' : undefined;
  const entryOf = (base, key, wire, selectable, reason) => {
    const state = wire ? stateOf(key) : undefined;
    return { ...base, ...wire, ...(state ? { state } : {}), slots: slotsOf(), selectable, ...(reason ? { reason } : {}) };
  };

  const items = new Map();
  for (const [key, row] of rows) {
    const id = isSelectableLocalModel(row) ? idOf('model', key) : undefined;
    if (id === undefined) continue;
    const { wire, input } = factsOf(row, learned);
    items.set(key, { entry: entryOf({ id, kind: 'model', label: text(row.display_name) ?? key }, key, wire, true), key, input });
  }
  const roles = [];
  for (const [name, role] of Object.entries(table)) {
    const id = idOf('role', name);
    if (id === undefined) continue;
    const target = items.get(role.model) ?? null, row = rows.get(role.model), mode = text(role.mode);
    const base = { id, kind: 'role', label: name, targetKey: role.model, ...(row ? { targetLabel: text(row.display_name) ?? role.model } : {}), ...(mode ? { mode } : {}) };
    // Not routable: no such row (target-missing), a row that is archived or cannot start (unavailable), or a mode that nothing applies.
    const reason = !target ? (row ? 'unavailable' : 'target-missing') : mode ? 'mode-unsupported' : undefined;
    roles.push({ entry: entryOf(base, role.model, target ? factsOf(row, learned).wire : undefined, reason === undefined, reason), name, target });
  }
  const labelOf = key => text(rows.get(key)?.display_name) ?? key;
  const note = !status || typeof status !== 'object' ? undefined
    : holders.length ? 'GPU verliehen'
      : served && startup === 'ready' ? `Geladen: ${labelOf(served)}`
        : served && LOADING.has(startup) ? `Lädt: ${labelOf(served)}`
          : 'Kein Modell geladen';
  return immutable({ models: [...items.values()], roles, ...(note ? { note } : {}), baseURL: gatewayBaseURL(gateway) });
}

// ---------------------------------------------------------------------------------------------
// Reading

function readJson({ socketPath, port, timeoutMs, maxBytes }, path, signal) {
  if (port === undefined && process.platform === 'win32') {
    return curlControl({ socketPath, path, timeoutMs, maxBytes, signal }).catch(error => {
      const code = signal.aborted ? 'aborted' : error.status ? 'http-error'
        : error.killed || error.code === 28 ? 'timeout'
        : error.code === 63 || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'response-too-large'
        : error instanceof SyntaxError ? 'invalid-json' : 'connection-error';
      throw new IbError(code, `Inference Brain ${path} request failed.`, error, error.status);
    });
  }
  const endpoint = port === undefined ? { socketPath } : { hostname: '127.0.0.1', port };
  return new Promise((resolve, reject) => {
    let request, timer, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value);
    };
    const fail = error => { finish(error); request?.destroy(); };
    const onAbort = () => fail(new IbError('aborted', 'Inference Brain request was cancelled.'));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    request = http.request({ ...endpoint, method: 'GET', path, agent: false }, response => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        fail(new IbError('http-error', `Inference Brain ${path} returned HTTP ${response.statusCode}.`, undefined, response.statusCode)); return;
      }
      const pieces = []; let size = 0;
      response.on('data', piece => {
        size += piece.length;
        if (size > maxBytes) fail(new IbError('response-too-large', `Inference Brain ${path} exceeded its response limit.`));
        else pieces.push(piece);
      });
      response.on('error', error => fail(new IbError('connection-error', `Inference Brain ${path} connection failed.`, error)));
      response.on('aborted', () => fail(new IbError('connection-error', `Inference Brain ${path} response ended early.`)));
      response.on('end', () => {
        if (settled) return;
        try { finish(undefined, JSON.parse(Buffer.concat(pieces).toString('utf8'))); }
        catch (error) { finish(new IbError('invalid-json', `Inference Brain ${path} returned invalid JSON.`, error)); }
      });
    });
    request.on('error', error => finish(new IbError('connection-error', `Inference Brain ${path} connection failed.`, error)));
    timer = setTimeout(() => fail(new IbError('timeout', `Inference Brain ${path} request timed out.`)), timeoutMs);
    request.end();
  });
}

const RETRY_PAUSE_MS = 250;
/** The daemon answers a burst of reads now and then with 503: a daemon that answers is up, and answers the next read. A refused or dropped connection is a daemon that is down and is not asked again. */
const transient = error => error instanceof IbError && error.code === 'http-error' && error.status >= 500;

const pause = (ms, signal) => new Promise((resolve, reject) => {
  const onAbort = () => { clearTimeout(timer); reject(new IbError('aborted', 'Inference Brain request was cancelled.')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal.addEventListener('abort', onAbort, { once: true });
});

/** The required read: one retry after a short pause when the first failed in a way that passes, inside the one time limit of the read. */
async function readRequired(config, path, signal) {
  const deadline = Date.now() + config.timeoutMs;
  try { return await readJson(config, path, signal); }
  catch (error) {
    const left = deadline - Date.now() - RETRY_PAUSE_MS;
    if (!transient(error) || left < 100) throw error;
    await pause(RETRY_PAUSE_MS, signal);
    return readJson({ ...config, timeoutMs: left }, path, signal);
  }
}

const MAX_REMEMBERED_EFFORTS = 128;
const EFFORT_PROBE_TIMEOUT_MS = 500;

/** Remember native levels only after matching the model, alias and IB process on both reads. */
async function observeEfforts(config, status, models, signal) {
  const candidate = nativeEffortProbe(status, models?.models);
  if (!candidate || candidate.process === config.reasoning.observed) return;
  const bounded = { timeoutMs: Math.min(config.timeoutMs, EFFORT_PROBE_TIMEOUT_MS), maxBytes: config.maxBytes };
  const native = await readJson({ ...bounded, port: candidate.port }, '/v1/models', signal).catch(() => undefined);
  const levels = advertisedEfforts(native, candidate.row);
  if (levels === undefined) return;
  const confirmation = await readJson({ ...bounded, socketPath: config.socketPath }, '/status', signal).catch(() => undefined);
  if (nativeEffortProbe(confirmation, models?.models)?.process !== candidate.process) return;
  const { reasoning } = config;
  reasoning.observed = candidate.process;
  const current = reasoning.learned[candidate.key];
  if (current?.length === levels.length && current.every((level, index) => level === levels[index])) return;
  const entries = Object.entries(reasoning.learned).filter(([key]) => key !== candidate.key);
  reasoning.learned = Object.fromEntries([...entries.slice(1 - MAX_REMEMBERED_EFFORTS), [candidate.key, levels]]);
  await reasoning.cache?.set(reasoning.learned);
}

/** One refresh: /models is required; the status, gateway and native metadata are optional. */
async function readAll(config, signal) {
  const inner = new AbortController();
  const onAbort = () => inner.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const optional = path => readJson(config, path, inner.signal).catch(() => undefined);
    const [status, gateway, models] = await Promise.all([optional('/status'), optional('/gateway'), readRequired(config, '/models', inner.signal)]);
    await observeEfforts(config, status, models, inner.signal);
    return normalizeIb({ models, status, gateway, learned: config.reasoning.learned });
  } finally { signal.removeEventListener('abort', onAbort); inner.abort(); }
}

/** Read-only Unix HTTP reader with a short cache. Configuration is host-owned, never RPC input. */
export class IbCatalog {
  #config; #cached; #flight;
  constructor({ socketPath, timeoutMs = 5000, ttlMs = 30000, maxBytes = 1024 * 1024, effortCache } = {}) {
    if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0'))
      throw new Error('IbCatalog requires an absolute Unix socket path.');
    for (const [name, value, minimum] of [['timeoutMs', timeoutMs, 1], ['ttlMs', ttlMs, 0], ['maxBytes', maxBytes, 1]]) {
      if (!Number.isSafeInteger(value) || value < minimum || value > (name === 'maxBytes' ? 16 * 1024 * 1024 : 3600000))
        throw new Error(`Invalid catalog ${name}.`);
    }
    const reasoning = { cache: effortCache, learned: effortCache?.get() ?? {} };
    this.#config = Object.freeze({ socketPath, timeoutMs, ttlMs, maxBytes, reasoning });
  }

  get socketPath() { return this.#config.socketPath; }

  /** The normalized refresh (normalizeIb) plus `fetchedAt`. Rejects with an IbError. */
  get({ refresh = false, signal } = {}) {
    if (signal?.aborted) return Promise.reject(new IbError('aborted', 'Inference Brain request was cancelled.'));
    if (!refresh && this.#cached && Date.now() - this.#cached.fetchedAt < this.#config.ttlMs)
      return Promise.resolve(this.#cached);
    let flight = this.#flight;
    if (!flight || flight.controller.signal.aborted) {
      flight = { controller: new AbortController(), waiters: 0, settled: false };
      this.#flight = flight;
      flight.promise = readAll(this.#config, flight.controller.signal).then(value => {
        const snapshot = immutable({ ...value, fetchedAt: Date.now() });
        if (this.#flight === flight && !flight.controller.signal.aborted) this.#cached = snapshot;
        return snapshot;
      }, error => {
        if (this.#flight === flight) this.#cached = undefined;
        throw error;
      }).finally(() => {
        flight.settled = true;
        if (this.#flight === flight) this.#flight = undefined;
      });
    }
    flight.waiters++;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true; signal?.removeEventListener('abort', onAbort); flight.waiters--;
        if (!flight.waiters && !flight.settled) flight.controller.abort();
        if (error) reject(error); else resolve(value);
      };
      const onAbort = () => finish(new IbError('aborted', 'Inference Brain request was cancelled.'));
      signal?.addEventListener('abort', onAbort, { once: true });
      flight.promise.then(value => finish(undefined, value), error => finish(error));
    });
  }
}
