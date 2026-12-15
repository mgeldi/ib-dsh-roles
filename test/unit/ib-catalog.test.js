import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storageDomainRequire } from '../sdk-anchor.mjs';
import { makeRoleRemoteSpec } from '../../remote-spec.js';
import { IbCatalog, IbError, controlSocketPath, isSelectableLocalModel, normalizeIb } from '../../sources/ib-catalog.js';

const fixture = async name => JSON.parse(await readFile(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
const models = await fixture('ib-models');
const gateway = await fixture('ib-gateway');
const status = Object.fromEntries(await Promise.all(['idle', 'loaded', 'loading', 'sleeping', 'leased'].map(async name => [name, await fixture(`ib-status-${name}`)])));
const { entry: entrySchema } = makeRoleRemoteSpec(storageDomainRequire('zod').z).schemas;

const ALPHA = 'alpha-strata-iq3-s-262k', BETA = 'beta-ninfer-awq-128k';
const normalize = (extra = {}) => normalizeIb({ models, status: status.idle, gateway, ...extra });
const withRows = (rows, roles = models.roles) => ({ ...models, models: rows, roles });
const row = key => structuredClone(models.models.find(item => item.key === key));
const entryOf = (data, id) => [...data.models, ...data.roles].find(item => item.entry.id === id)?.entry;
const rejection = (fn, code) => assert.throws(fn, error => error instanceof IbError && error.code === code);

test('models: one entry per startable row, in catalog order; archived, backend-missing and remote rows are not listed', () => {
  const data = normalize();
  assert.deepEqual(data.models.map(item => item.key), [ALPHA, BETA, 'gamma-llamacpp-32k', 'delta-vllm-65k', 'epsilon-old-daemon-8k', 'iota-modes-262k']);
  assert.deepEqual(models.models.filter(isSelectableLocalModel).map(item => item.key), data.models.map(item => item.key));
  assert.deepEqual(data.models[0].entry, {
    id: ALPHA, kind: 'model', label: 'Alpha Strata IQ3_S 262K', context: 262144, vision: true, speedTps: 206, speedTier: 'very-fast',
    engine: 'strata', slots: ['orchestrator', 'implementer'], selectable: true,
  });
});

test('roles: one entry per row of the table, in its order, facts copied from the target row', () => {
  const data = normalize();
  assert.deepEqual(data.roles.map(item => item.entry.id), ['role:archivist', 'role:coder', 'role:ghost', 'role:planner', 'role:reviewer']);
  assert.deepEqual(entryOf(data, 'role:planner'), {
    id: 'role:planner', kind: 'role', label: 'planner', targetKey: ALPHA, targetLabel: 'Alpha Strata IQ3_S 262K', context: 262144, vision: true,
    speedTps: 206, speedTier: 'very-fast', engine: 'strata', slots: ['orchestrator', 'implementer'], selectable: true,
  });
  assert.equal(data.roles.find(item => item.name === 'planner').target, data.models[0], 'a routable role points at its model item');
});

test('an absent roles table is an empty list of roles', () => {
  const { roles, ...older } = models;
  assert.deepEqual(normalizeIb({ models: older }).roles, []);
  assert.deepEqual(normalizeIb({ models: { ...models, roles: {} } }).roles, []);
});

test('a role with a mode is listed with it and cannot be selected; a role whose target cannot start says why', () => {
  const data = normalize();
  const reviewer = entryOf(data, 'role:reviewer');
  assert.equal(reviewer.selectable, false); assert.equal(reviewer.reason, 'mode-unsupported'); assert.equal(reviewer.mode, 'thinking');
  assert.equal(reviewer.targetKey, 'iota-modes-262k'); assert.equal(reviewer.context, 262144, 'a mode role keeps the facts of its target');
  assert.equal(data.roles.find(item => item.name === 'reviewer').target.key, 'iota-modes-262k');
  // archived card: the row exists, nothing starts it; no row at all: target-missing. Neither shows facts of a model that cannot run.
  assert.deepEqual(entryOf(data, 'role:archivist'), { id: 'role:archivist', kind: 'role', label: 'archivist', targetKey: 'zeta-archived-262k',
    targetLabel: 'Zeta Archived 262K', slots: ['orchestrator', 'implementer'], selectable: false, reason: 'unavailable' });
  assert.deepEqual(entryOf(data, 'role:ghost'), { id: 'role:ghost', kind: 'role', label: 'ghost', targetKey: 'no-such-model-262k',
    slots: ['orchestrator', 'implementer'], selectable: false, reason: 'target-missing' });
  assert.equal(data.roles.find(item => item.name === 'ghost').target, null);
  assert.equal(entryOf(data, 'role:coder').reason, undefined);
});

test('vision: the row\'s true and false are kept; null or absent leaves the entry silent and the capability list decides the route input', () => {
  const data = normalize();
  const input = key => data.models.find(item => item.key === key).input;
  assert.equal(entryOf(data, ALPHA).vision, true); assert.deepEqual(input(ALPHA), ['text', 'image']);
  assert.equal(entryOf(data, 'gamma-llamacpp-32k').vision, false, 'false stays false although the capability list says vision');
  assert.deepEqual(input('gamma-llamacpp-32k'), ['text']);
  assert.equal('vision' in entryOf(data, 'delta-vllm-65k'), false, 'null: unknown');
  assert.deepEqual(input('delta-vllm-65k'), ['text', 'image'], 'null: the capability list decides the route');
  assert.equal('vision' in entryOf(data, 'epsilon-old-daemon-8k'), false, 'absent: unknown');
  assert.deepEqual(input('epsilon-old-daemon-8k'), ['text'], 'absent and no capability: text');
});

test('context is the slot context, else the context; engine falls back to the backend kind', () => {
  const data = normalize();
  assert.equal(entryOf(data, 'gamma-llamacpp-32k').context, 32768, 'slot_context of a split-evenly launch');
  assert.equal(entryOf(data, 'delta-vllm-65k').context, 65536, 'slot_context null');
  assert.equal(entryOf(data, 'epsilon-old-daemon-8k').context, 8192, 'a daemon without slot_context');
  assert.equal(entryOf(data, 'epsilon-old-daemon-8k').engine, 'llama-cpp');
  assert.equal(entryOf(data, BETA).engine, 'ninfer');
  const none = row(ALPHA); none.context = 0; delete none.slot_context;
  assert.equal('context' in entryOf(normalizeIb({ models: withRows([none], {}) }), ALPHA), false);
});

test('speed: measured decode speed only with 2000 decoded tokens behind it; the tier word unless it is unknown', () => {
  const data = normalize();
  assert.equal(entryOf(data, ALPHA).speedTps, 206, 'rounded');
  assert.equal(entryOf(data, BETA).speedTps, 193);
  assert.equal('speedTps' in entryOf(data, 'gamma-llamacpp-32k'), false, '1999 tokens');
  assert.equal(entryOf(data, 'delta-vllm-65k').speedTps, 88, '2000 tokens');
  assert.equal('speedTier' in entryOf(data, 'gamma-llamacpp-32k'), false, 'unknown is no word');
  assert.equal(entryOf(data, 'delta-vllm-65k').speedTier, 'fast');
  assert.equal('speedTps' in entryOf(data, 'epsilon-old-daemon-8k'), false, 'no history at all');
  const tiny = row(ALPHA); tiny.performance_history.history.decode_tps = 0.2;
  assert.equal('speedTps' in entryOf(normalizeIb({ models: withRows([tiny], {}) }), ALPHA), false, 'a speed that rounds to nothing is not one');
});

test('state: loaded, loading and sleeping, for a model and for the role that points at it', () => {
  const loaded = normalize({ status: status.loaded });
  assert.equal(entryOf(loaded, ALPHA).state, 'loaded'); assert.equal(entryOf(loaded, 'role:planner').state, 'loaded');
  assert.equal('state' in entryOf(loaded, BETA), false);
  assert.equal(entryOf(normalize({ status: status.loading }), ALPHA).state, 'loading');
  const asleep = normalize({ status: status.sleeping });
  assert.equal(entryOf(asleep, BETA).state, 'sleeping'); assert.equal(entryOf(asleep, 'role:coder').state, 'sleeping');
  assert.equal('state' in entryOf(asleep, ALPHA), false);
  assert.equal('state' in entryOf(normalize({ status: status.idle }), ALPHA), false);
  assert.equal('state' in entryOf(normalize({ status: undefined }), ALPHA), false, '/status failed: no marks');
  assert.equal('state' in entryOf(loaded, 'role:ghost'), false, 'a target that does not exist is never loaded');
});

test('note: what is loaded, nothing, or the card lent out; absent when /status is unknown', () => {
  assert.equal(normalize({ status: status.loaded }).note, 'Geladen: Alpha Strata IQ3_S 262K');
  assert.equal(normalize({ status: status.loading }).note, 'Lädt: Alpha Strata IQ3_S 262K');
  assert.equal(normalize({ status: status.idle }).note, 'Kein Modell geladen');
  assert.equal(normalize({ status: status.sleeping }).note, 'Kein Modell geladen');
  assert.equal(normalize({ status: status.leased }).note, 'GPU verliehen');
  assert.equal(normalize({ status: { ...status.loaded, lease: { holders: [{ id: 'l1', holder: 'render' }] } } }).note, 'GPU verliehen', 'a lease outranks a loaded model');
  assert.equal('note' in normalize({ status: undefined }), false);
});

test('the base URL is the public port as /gateway states it', () => {
  assert.equal(normalize().baseURL, 'http://127.0.0.1:8081/v1');
  assert.equal(normalize({ gateway: { ...gateway, address: '0.0.0.0', port: 9000 } }).baseURL, 'http://127.0.0.1:9000/v1', 'a wildcard bind is reached on loopback');
  assert.equal(normalize({ gateway: { ...gateway, address: '::', port: 9000 } }).baseURL, 'http://127.0.0.1:9000/v1');
  assert.equal(normalize({ gateway: { ...gateway, address: '::1' } }).baseURL, 'http://[::1]:8081/v1');
  assert.equal(normalize({ gateway: { ...gateway, address: '192.168.1.5', port: 8080 } }).baseURL, 'http://192.168.1.5:8080/v1');
  for (const bad of [undefined, null, {}, { ...gateway, listening: false }, { ...gateway, port: 0 }, { ...gateway, port: 70000 }, { ...gateway, port: '8081' },
    { ...gateway, address: 'a/b' }, { ...gateway, address: 5 }]) assert.equal(normalize({ gateway: bad }).baseURL, undefined, JSON.stringify(bad));
});

test('every entry is a wire entry: the strict schema accepts it and nothing of the row leaks', () => {
  const data = normalize({ status: status.loaded });
  for (const { entry } of [...data.models, ...data.roles]) assert.equal(entrySchema.safeParse(entry).success, true, entry.id);
  const text = JSON.stringify([...data.models.map(item => item.entry), ...data.roles.map(item => item.entry)]);
  for (const secret of ['/srv/fixture-models', '/opt/fixture', 'Private note', 'electricity', 'fixture/', 'local_path', 'performance_history'])
    assert.equal(text.includes(secret), false, secret);
  assert.equal(data.models.some(item => 'input' in item.entry), false, 'the route input stays out of the entry');
});

test('the result is deeply frozen', () => {
  const data = normalize({ status: status.loaded });
  assert.throws(() => { data.models[0].entry.label = 'x'; }, TypeError);
  assert.throws(() => { data.roles[0].entry.slots.push('x'); }, TypeError);
  assert.throws(() => { data.models.push(1); }, TypeError);
});

test('ids that make no selection id are skipped, not guessed', () => {
  const odd = row(ALPHA); odd.key = 'has:colon';
  const data = normalizeIb({ models: withRows([odd, row(BETA)], { 'bad name': { model: BETA, mode: null }, fine: { model: BETA, mode: null } }) });
  assert.deepEqual(data.models.map(item => item.key), [BETA]);
  assert.deepEqual(data.roles.map(item => item.name), ['fine']);
});

test('an invalid document is refused as a whole', () => {
  for (const bad of [null, [], {}, { models: {} }, { models: [null] }, { models: [{}] }, { models: [{ key: ALPHA }, { key: ALPHA }] },
    { models: [{ key: ALPHA, context: -1 }] }, { models: [], roles: [] }, { models: [], roles: { x: null } }, { models: [], roles: { x: { mode: null } } },
    { models: [], roles: { x: { model: ALPHA, mode: 3 } } }]) rejection(() => normalizeIb({ models: bad }), 'invalid-catalog');
});

test('the control socket path: setting, then $INFERENCE_BRAIN_SOCKET, then the runtime directory, then /run/user/<uid>', () => {
  const host = { platform: 'linux', uid: 7, usable: () => true };
  const env = { INFERENCE_BRAIN_SOCKET: '/x/env.sock', XDG_RUNTIME_DIR: '/run/xdg' };
  assert.equal(controlSocketPath({ configured: '/x/set.sock', env, ...host }), '/x/set.sock');
  assert.equal(controlSocketPath({ env, ...host }), '/x/env.sock');
  assert.equal(controlSocketPath({ env: { XDG_RUNTIME_DIR: '/run/xdg' }, ...host }), '/run/xdg/inference-brain/control.sock');
  assert.equal(controlSocketPath({ env: {}, ...host }), '/run/user/7/inference-brain/control.sock');
  assert.equal(controlSocketPath({ configured: '', env: {}, ...host }), '/run/user/7/inference-brain/control.sock', 'an empty setting is no setting');
});

// --- reading, against a fake control socket ---------------------------------------------------

async function daemon(t, handlers = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ib-unit-'));
  const socketPath = join(dir, 'control.sock');
  const requests = [];
  const answers = { '/models': models, '/status': status.loaded, '/gateway': gateway, ...handlers };
  const server = createServer(async (req, res) => {
    requests.push(req.url);
    const answer = answers[req.url];
    if (typeof answer === 'function') { await answer(req, res); return; }
    if (answer === undefined) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  return { socketPath, requests, answers };
}

test('one refresh reads /models, /status and /gateway and answers the normalized result', async t => {
  const d = await daemon(t);
  const data = await new IbCatalog({ socketPath: d.socketPath }).get();
  assert.deepEqual([...d.requests].sort(), ['/gateway', '/models', '/status']);
  assert.equal(data.models.length, 6); assert.equal(data.roles.length, 5);
  assert.equal(data.note, 'Geladen: Alpha Strata IQ3_S 262K'); assert.equal(data.baseURL, 'http://127.0.0.1:8081/v1');
  assert.equal(entryOf(data, 'role:planner').state, 'loaded');
  assert.equal(typeof data.fetchedAt, 'number');
});

test('the answer is cached for the ttl and forced fresh by refresh', async t => {
  const d = await daemon(t);
  const catalog = new IbCatalog({ socketPath: d.socketPath });
  const first = await catalog.get();
  assert.equal(await catalog.get(), first); assert.equal(d.requests.length, 3);
  const second = await catalog.get({ refresh: true });
  assert.notEqual(second, first); assert.equal(d.requests.length, 6);
  const zero = new IbCatalog({ socketPath: d.socketPath, ttlMs: 0 });
  await zero.get(); await zero.get(); assert.equal(d.requests.length, 12, 'ttl 0 never caches');
});

test('concurrent callers share one refresh', async t => {
  const d = await daemon(t);
  const catalog = new IbCatalog({ socketPath: d.socketPath });
  const [a, b] = await Promise.all([catalog.get(), catalog.get({ refresh: true })]);
  assert.equal(a, b); assert.equal(d.requests.length, 3);
});

test('a failed /status or /gateway only removes its part', async t => {
  const d = await daemon(t, { '/status': (req, res) => { res.writeHead(500); res.end('x'); }, '/gateway': undefined });
  const data = await new IbCatalog({ socketPath: d.socketPath }).get();
  assert.equal(data.models.length, 6);
  assert.equal('note' in data, false); assert.equal(data.baseURL, undefined);
  assert.equal('state' in entryOf(data, ALPHA), false);
});

test('a failed /models fails the refresh with a code that says why', async t => {
  const missing = await daemon(t, { '/models': undefined });
  await assert.rejects(new IbCatalog({ socketPath: missing.socketPath }).get(), error => error instanceof IbError && error.code === 'http-error');
  const broken = await daemon(t, { '/models': (req, res) => { res.writeHead(200); res.end('{nope'); } });
  await assert.rejects(new IbCatalog({ socketPath: broken.socketPath }).get(), error => error.code === 'invalid-json');
  const wrong = await daemon(t, { '/models': { models: 'x' } });
  await assert.rejects(new IbCatalog({ socketPath: wrong.socketPath }).get(), error => error.code === 'invalid-catalog');
  const big = await daemon(t);
  await assert.rejects(new IbCatalog({ socketPath: big.socketPath, maxBytes: 1000 }).get(), error => error.code === 'response-too-large');
  const slow = await daemon(t, { '/models': () => {} });
  await assert.rejects(new IbCatalog({ socketPath: slow.socketPath, timeoutMs: 50 }).get(), error => error.code === 'timeout');
  await assert.rejects(new IbCatalog({ socketPath: join(tmpdir(), 'ib-unit-no-such', 'control.sock') }).get(), error => error.code === 'connection-error');
});

test('a 503 on /models is retried once after a short pause, inside the time limit of the read', async t => {
  let calls = 0;
  const flaky = failures => (req, res) => { calls++; if (calls <= failures) { res.writeHead(503); res.end(); return; } res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(models)); };
  const once = await daemon(t, { '/models': flaky(1) });
  const started = Date.now();
  assert.equal((await new IbCatalog({ socketPath: once.socketPath }).get()).models.length, 6, 'the second read answered');
  assert.equal(calls, 2); assert.ok(Date.now() - started >= 200, 'after a pause');
  calls = 0;
  const twice = await daemon(t, { '/models': flaky(5) });
  await assert.rejects(new IbCatalog({ socketPath: twice.socketPath }).get(), error => error.code === 'http-error' && error.status === 503);
  assert.equal(calls, 2, 'one retry, not more');
  calls = 0;
  const tight = await daemon(t, { '/models': flaky(1) });
  await assert.rejects(new IbCatalog({ socketPath: tight.socketPath, timeoutMs: 300 }).get(), error => error.code === 'http-error', 'no room for a pause and a second read inside 300 ms');
  assert.equal(calls, 1);
  calls = 0;
  const missing = await daemon(t, { '/models': (req, res) => { calls++; res.writeHead(404); res.end(); } });
  await assert.rejects(new IbCatalog({ socketPath: missing.socketPath }).get(), error => error.status === 404);
  assert.equal(calls, 1, 'an answer that will not change is not asked again');
  calls = 0;
  const dropping = await daemon(t, { '/models': (req, res) => { calls++; req.socket.destroy(); } });
  await assert.rejects(new IbCatalog({ socketPath: dropping.socketPath }).get(), error => error.code === 'connection-error');
  assert.equal(calls, 1, 'a dropped connection is a daemon that is down: not asked again');
});

test('a caller that leaves during the pause ends the read at once', async t => {
  const d = await daemon(t, { '/models': (req, res) => { res.writeHead(503); res.end(); } });
  const controller = new AbortController(), started = Date.now();
  const pending = new IbCatalog({ socketPath: d.socketPath }).get({ signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, error => error.code === 'aborted');
  assert.ok(Date.now() - started < 240, 'it did not wait for the pause to end');
});

test('a failure is not cached', async t => {
  const d = await daemon(t, { '/models': (req, res) => { res.writeHead(500); res.end(); } });
  const catalog = new IbCatalog({ socketPath: d.socketPath });
  await assert.rejects(catalog.get(), /HTTP 500/);
  d.answers['/models'] = models;
  assert.equal((await catalog.get()).models.length, 6);
});

test('an aborted caller is refused, and the last caller leaving cancels the reads', async t => {
  const d = await daemon(t, { '/models': () => {} });
  const catalog = new IbCatalog({ socketPath: d.socketPath });
  const controller = new AbortController();
  const pending = catalog.get({ signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, error => error instanceof IbError && error.code === 'aborted');
  await assert.rejects(catalog.get({ signal: AbortSignal.abort() }), error => error.code === 'aborted');
  d.answers['/models'] = models;
  assert.equal((await catalog.get()).roles.length, 5, 'the next caller starts a new refresh');
});

test('the constructor refuses a relative or odd configuration', () => {
  for (const bad of [{}, { socketPath: 'relative.sock' }, { socketPath: '/x\0y' }, { socketPath: '/x', timeoutMs: 0 }, { socketPath: '/x', ttlMs: -1 }, { socketPath: '/x', maxBytes: 0 }])
    assert.throws(() => new IbCatalog(bad));
});
