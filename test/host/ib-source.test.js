import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime, LlmAdapter } from '@deepseek-ai/dsh-llm';
import { HermesRouter } from '../../runtime/router.js';
import { HermesControl } from '../../runtime/control.js';
import { createRouteKeyRegistry } from '../../runtime/route-registry.js';
import { storageDomainRequire } from '../sdk-anchor.mjs';
import { makeRoleRemoteSpec } from '../../remote-spec.js';
import { IbCatalog } from '../../sources/ib-catalog.js';
import { createIbSource, ibProvider, FALLBACK_BASE_URL } from '../../sources/ib-source.js';
import { assertSource } from '../../sources/source.js';

const fixture = async name => JSON.parse(await readFile(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
const MODELS = await fixture('ib-models'), GATEWAY = await fixture('ib-gateway');
const STATUS = { idle: await fixture('ib-status-idle'), loaded: await fixture('ib-status-loaded') };
const { group: groupSchema } = makeRoleRemoteSpec(storageDomainRequire('zod').z).schemas;
const ALPHA = 'alpha-strata-iq3-s-262k', BETA = 'beta-ninfer-awq-128k';

const text = (role, value) => ({ role, content: [{ type: 'text', text: value }] });
const collect = async iterable => { const chunks = []; for await (const chunk of iterable) chunks.push(chunk); return chunks; };
const entriesOf = snapshot => new Map(snapshot.groups.flatMap(group => group.entries.map(entry => [entry.id, entry])));
const sha = id => 'hermesbrain-role-' + createHash('sha256').update(id).digest('hex');

/** A fake Inference Brain: its control socket (/models, /status, /gateway, POST /switch) and its public port. */
async function daemon(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ib-host-'));
  const socketPath = join(dir, 'control.sock');
  const state = { models: structuredClone(MODELS), served: undefined, gateway: undefined, failStatus: false, failModels: 0, events: [], requests: [] };
  const control = createServer(async (req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && req.url === '/switch') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      state.served = JSON.parse(raw).model; state.events.push('switch:' + state.served); json(200, { ok: true }); return;
    }
    if (req.url === '/models') { if (state.failModels > 0) { state.failModels--; json(503, {}); return; } json(200, state.models); return; }
    if (req.url === '/gateway') { state.gateway ? json(200, state.gateway) : json(404, {}); return; }
    if (req.url === '/status') {
      if (state.failStatus) { json(500, {}); return; }
      state.events.push('status:' + (state.served ?? 'none'));
      json(200, state.served ? { ...STATUS.loaded, model: state.served } : STATUS.idle); return;
    }
    json(404, {});
  });
  const port = createServer(async (req, res) => {
    state.requests.push([req.method, req.url]);
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    const body = JSON.parse(raw); state.requests.at(-1).push(body); state.events.push('post:' + body.model);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    emit({ content: 'Ready.' }); emit({}, 'stop'); res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => { control.once('error', reject); control.listen(socketPath, resolve); });
  await new Promise((resolve, reject) => { port.once('error', reject); port.listen(0, '127.0.0.1', resolve); });
  state.baseURL = `http://127.0.0.1:${port.address().port}/v1`;
  state.gateway = { ...GATEWAY, port: port.address().port };
  let controlOpen = true;
  const closeControl = async () => { if (!controlOpen) return; controlOpen = false; control.closeAllConnections(); await new Promise(resolve => control.close(resolve)); };
  t.after(async () => { await closeControl(); port.closeAllConnections(); await new Promise(resolve => port.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  return Object.assign(state, { socketPath, closeControl });
}

/** A source over the fake daemon, with the real router and control client in front of it. */
async function fixtureSource(t, { baseURL, configure } = {}) {
  const d = await daemon(t); configure?.(d);
  const ctx = new Context(); await ctx.plugin(LlmRuntime);
  const keyRegistry = createRouteKeyRegistry(() => new Map());
  const router = new HermesRouter({ modelKeys: new Map(), control: new HermesControl({ socketPath: d.socketPath }), pollIntervalMs: 10 });
  const update = () => router.replaceModelKeys(keyRegistry.modelKeys());
  const routing = { router, registerModelKeys(next) {
    const remove = keyRegistry.register(next); update();
    const handle = () => { remove(); update(); };
    handle.replace = entries => { remove.replace(entries); update(); };
    return handle;
  } };
  const catalog = new IbCatalog({ socketPath: d.socketPath });
  const source = createIbSource(ctx, { catalog, baseURL: baseURL === 'port' ? d.baseURL : baseURL, sharedRouting: routing });
  t.after(async () => { source.dispose(); await ctx.fiber.dispose(); });
  return { d, ctx, source, router, routing, keyRegistry,
    request: (route, extra) => ({ ...route, messages: [text('system', 'Stable instructions.'), text('user', 'Check.')], maxTokens: 64, ...extra }),
    posts: () => d.requests.filter(item => item[0] === 'POST') };
}

test('the source implements the interface and owns role ids and bare keys, not other sources', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  assert.equal(assertSource(f.source), f.source); assert.equal(f.source.id, 'ib');
  for (const id of ['role:planner', ALPHA]) assert.equal(f.source.owns(id), true, id);
  for (const id of ['cloud:sonnet-5-5', '', 'a:b:c', undefined]) assert.equal(f.source.owns(id), false, String(id));
});

test('snapshot: the two groups, entries from the daemon, nothing loaded or sent', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  const snapshot = await f.source.snapshot();
  assert.equal(snapshot.status, 'ok'); assert.equal(snapshot.note, 'Kein Modell geladen');
  assert.deepEqual(snapshot.groups.map(({ id, tier, order, entries }) => [id, tier, order, entries.length]), [['ib-roles', 'candidates', 10, 5], ['ib-models', 'all', 100, 6]]);
  const entries = entriesOf(snapshot);
  assert.equal(entries.get('role:planner').targetKey, ALPHA); assert.equal(entries.get('role:planner').selectable, true);
  assert.equal(entries.get('role:reviewer').reason, 'mode-unsupported');
  assert.equal(entries.get(ALPHA).label, 'Alpha Strata IQ3_S 262K');
  for (const { order, ...group } of snapshot.groups) assert.equal(groupSchema.safeParse({ ...group, source: 'ib' }).success, true, group.id);
  assert.equal(JSON.stringify(snapshot).includes('/srv/fixture-models'), false);
  assert.deepEqual(f.d.events.filter(event => event.startsWith('switch')), [], 'listing loads nothing');
  assert.deepEqual(f.d.requests, [], 'and sends nothing to the port');
});

test('routes: one provider and one compact sibling per routable entry, with the facts of the daemon', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  assert.equal(f.ctx.llm.listProviders().length, 16, '6 models + 2 routable roles, each with a compact sibling');
  assert.equal(f.keyRegistry.modelKeys().size, 16);
  for (const id of [ALPHA, 'delta-vllm-65k', 'role:planner']) {
    const route = f.source.routeFor(id);
    assert.deepEqual(await f.ctx.llm.listModels(route.provider), []);
    assert.equal((await f.ctx.llm.resolveModelInfo(route.provider, route.model)).name, 'Inference Brain');
  }
  const info = async id => { const route = f.source.routeFor(id); return f.ctx.llm.resolveModelInfo(route.provider, route.model); };
  assert.equal((await info(ALPHA)).context.contextWindow, 262144);
  assert.deepEqual((await info(ALPHA)).inputModalities, ['text', 'image']);
  assert.equal((await info('gamma-llamacpp-32k')).context.contextWindow, 32768, 'the slot context');
  assert.deepEqual((await info('gamma-llamacpp-32k')).inputModalities, ['text'], 'vision false');
  assert.deepEqual((await info('delta-vllm-65k')).inputModalities, ['text', 'image'], 'vision null: the capability list');
  assert.equal((await info('role:planner')).context.contextWindow, 262144, 'a role carries the facts of its model');
  assert.equal(Object.isFrozen(f.source.routeFor(ALPHA)), true); assert.equal(Object.isFrozen(f.source.compactRouteFor(ALPHA)), true);
  // The Inference Brain models offer no reasoning level: an explicit effort is refused, and no default is substituted.
  assert.throws(() => f.source.routeFor(ALPHA, 'high'), error => error.code === 'HERMES_CATALOG_KEY' && /not offered/.test(error.message));
  assert.deepEqual({ ...f.source.routeFor(ALPHA, undefined) }, { ...f.source.routeFor(ALPHA) });
});

test('provider ids: a model entry keeps the id it has today; a role is hashed from its selection id', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  assert.equal(f.source.routeFor(ALPHA).provider, sha(ALPHA));
  assert.equal(f.source.routeFor('role:planner').provider, sha('role:planner'));
  assert.equal(f.source.compactRouteFor('role:planner').provider, sha('role:planner') + '-compact');
  assert.equal(ibProvider(ALPHA), sha(ALPHA));
  assert.equal(f.source.routeFor(ALPHA).model, 'hermes-brain');
});

test('a role entry loads its target model and sends the role name; the port is never asked who it is', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  const chunks = await collect(f.ctx.llm.stream(f.request(f.source.routeFor('role:planner'))));
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta'));
  assert.deepEqual(f.posts().map(item => item[2].model), ['planner']);
  assert.ok(f.d.events.indexOf('switch:' + ALPHA) >= 0 && f.d.events.indexOf('switch:' + ALPHA) < f.d.events.indexOf('post:planner'), 'the switch comes first');
  assert.deepEqual(f.d.requests.filter(item => item[0] !== 'POST'), [], 'no GET /v1/models');
});

test('a model entry loads its key and sends its key; a second request on the loaded model does not switch', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor(BETA))));
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor(BETA))));
  assert.deepEqual(f.posts().map(item => item[2].model), [BETA, BETA]);
  assert.deepEqual(f.d.events.filter(event => event.startsWith('switch')), ['switch:' + BETA]);
});

test('the same model under a role and under its key: two names on the wire, one load', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor('role:planner'))));
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor(ALPHA))));
  assert.deepEqual(f.posts().map(item => item[2].model), ['planner', ALPHA]);
  assert.deepEqual(f.d.events.filter(event => event.startsWith('switch')), ['switch:' + ALPHA]);
});

test('a compact sibling takes the same load and name with thinking off; the ordinary route does not', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  await collect(f.ctx.llm.stream(f.request(f.source.compactRouteFor('role:coder'), { purpose: 'compaction' })));
  const body = f.posts().at(-1)[2];
  assert.equal(body.model, 'coder'); assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false, preserve_thinking: false });
  assert.ok(f.d.events.includes('switch:' + BETA));
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor('role:coder'))));
  assert.equal(f.posts().at(-1)[2].chat_template_kwargs, undefined);
  const compact = f.source.compactRouteFor(ALPHA);
  assert.equal(f.source.compactRouteForRoute(compact.provider, 'hermes-brain'), compact);
  assert.equal(f.source.compactRouteForRoute(f.source.routeFor(ALPHA).provider, 'hermes-brain'), compact);
  assert.throws(() => f.source.compactRouteForRoute(compact.provider, 'other'), error => error.code === 'HERMES_CATALOG_KEY');
  assert.equal(f.source.compactRouteForRoute('anthropic', 'claude'), undefined, 'a provider of another source is not its business');
  assert.equal(f.source.compactRouteForRoute(sha('role:gone'), 'hermes-brain'), undefined, 'nor one it does not know');
});

test('a request is refused before it is sent when the loaded model cannot be confirmed', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot(); f.d.failStatus = true;
  const finish = (await collect(f.ctx.llm.stream(f.request(f.source.routeFor('role:planner'))))).find(chunk => chunk.type === 'finish');
  assert.equal(finish.reason.kind, 'error'); assert.match(finish.reason.failure.message, /Inference Brain could not confirm/);
  assert.deepEqual(f.posts(), []);
});

test('a request goes out only when the model that runs is the entry\'s own, whatever the router believes', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  f.router.replaceModelKeys(new Map());   // unkeyed: the router would not look at the supervisor at all
  f.d.served = BETA;
  const refused = (await collect(f.ctx.llm.stream(f.request(f.source.routeFor('role:planner'))))).find(chunk => chunk.type === 'finish');
  assert.equal(refused.reason.kind, 'error'); assert.match(refused.reason.failure.message, /Inference Brain could not confirm/);
  assert.deepEqual(f.posts(), []);
  f.router.replaceModelKeys(new Map()); f.d.served = ALPHA;
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor('role:planner'))));
  assert.deepEqual(f.posts().map(item => item[2].model), ['planner'], 'the planner\'s own model runs: it goes out');
});

test('a re-pointed role keeps its provider and takes the new key, window and image input at the next refresh', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  const before = f.source.routeFor('role:planner');
  assert.equal(f.router.modelKeyFor(before.provider), ALPHA);
  const prepared = await f.ctx.llm.prepareCall({ ...before, maxTokens: 64 });
  f.d.models.roles.planner.model = BETA;
  const snapshot = await f.source.snapshot({ refresh: true });
  assert.equal(entriesOf(snapshot).get('role:planner').targetKey, BETA);
  const after = f.source.routeFor('role:planner');
  assert.equal(after.provider, before.provider, 'the same provider');
  assert.equal(f.router.modelKeyFor(after.provider), BETA, 'another key to load');
  assert.equal((await f.ctx.llm.resolveModelInfo(after.provider, after.model)).context.contextWindow, 131072);
  assert.equal(prepared.context.contextWindow, 262144, 'a call prepared before keeps what it captured');
  await collect(f.ctx.llm.stream(f.request(after)));
  assert.deepEqual(f.d.events.filter(event => event.startsWith('switch')), ['switch:' + BETA]);
  assert.equal(f.posts().at(-1)[2].model, 'planner');
  await collect(prepared.stream({ ...f.request(before), ...prepared.config }));
  assert.deepEqual(f.d.events.filter(event => event.startsWith('switch')), ['switch:' + BETA, 'switch:' + ALPHA], 'the prepared call still loads the model it was prepared for');
  assert.equal(f.posts().at(-1)[2].model, 'planner');
});

test('a deleted role is refused with the catalog-key error, and nothing is substituted', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  const provider = f.source.routeFor('role:planner').provider;
  delete f.d.models.roles.planner;
  const snapshot = await f.source.snapshot({ refresh: true });
  assert.equal(entriesOf(snapshot).has('role:planner'), false);
  for (const call of [() => f.source.routeFor('role:planner'), () => f.source.compactRouteFor('role:planner')])
    assert.throws(call, error => error.name === 'LlmError' && error.code === 'HERMES_CATALOG_KEY' && /absent from the current catalog/.test(error.message));
  assert.equal(f.keyRegistry.modelKeys().has(provider), false);
  assert.throws(() => f.source.routeFor('no-such-model'), error => error.code === 'HERMES_CATALOG_KEY');
  assert.ok(f.source.routeFor(ALPHA), 'the model itself is still there');
});

test('a role that cannot be used is listed and refuses with its reason', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  assert.throws(() => f.source.routeFor('role:reviewer'), error => error.code === 'HERMES_CATALOG_KEY' && /runtime mode/.test(error.message));
  for (const id of ['role:archivist', 'role:ghost'])
    assert.throws(() => f.source.routeFor(id), error => error.code === 'HERMES_CATALOG_KEY' && /not available/.test(error.message), id);
  assert.throws(() => f.source.compactRouteFor('role:reviewer'), error => /runtime mode/.test(error.message));
  assert.equal(f.ctx.llm.listProviders().length, 16, 'no route is registered for them');
});

test('Inference Brain not answering: status down, the entries of the last good read without their marks, and its routes stay', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  f.d.served = ALPHA;
  const good = await f.source.snapshot();
  assert.equal(entriesOf(good).get(ALPHA).state, 'loaded', 'the good read marks the loaded model');
  const route = f.source.routeFor('role:planner'), provider = route.provider;
  await f.d.closeControl();
  const snapshot = await f.source.snapshot({ refresh: true });
  assert.equal(snapshot.status, 'down'); assert.equal(snapshot.message, 'Inference Brain antwortet nicht.');
  assert.deepEqual(snapshot.groups.map(group => [group.id, group.entries.length]), [['ib-roles', 5], ['ib-models', 6]], 'the dialog keeps listing what it listed');
  assert.deepEqual([...entriesOf(snapshot).keys()], [...entriesOf(good).keys()]);
  assert.equal([...entriesOf(snapshot).values()].some(entry => 'state' in entry), false, 'what is loaded cannot be vouched for now');
  for (const { order, ...group } of snapshot.groups) assert.equal(groupSchema.safeParse({ ...group, source: 'ib' }).success, true, group.id);
  assert.equal('note' in snapshot, false);
  assert.equal(f.source.routeFor('role:planner'), route, 'the route of the last refresh');
  assert.equal(f.keyRegistry.modelKeys().get(provider), ALPHA);
  assert.equal(f.source.compactRouteForRoute(provider, 'hermes-brain').provider, provider + '-compact');
  const finish = (await collect(f.ctx.llm.stream(f.request(route)))).find(chunk => chunk.type === 'finish');
  assert.equal(finish.reason.kind, 'error', 'a request cannot confirm the model and is refused');
  assert.deepEqual(f.posts(), []);
});

test('a source that has never read lists nothing while it does not answer', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.d.closeControl();
  const snapshot = await f.source.snapshot();
  assert.equal(snapshot.status, 'down');
  assert.deepEqual(snapshot.groups.map(group => [group.id, group.entries.length]), [['ib-roles', 0], ['ib-models', 0]]);
});

test('one 503 on /models is retried and nothing shows; a failure that lasts keeps the entries and the routes', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  f.d.failModels = 1;
  const retried = await f.source.snapshot({ refresh: true });
  assert.equal(retried.status, 'ok'); assert.equal(entriesOf(retried).size, 11, 'the second read answered');
  f.d.failModels = Infinity;
  const failed = await f.source.snapshot({ refresh: true });
  assert.equal(failed.status, 'error'); assert.match(failed.message, /unbrauchbare Antwort/);
  assert.equal(entriesOf(failed).size, 11, 'the dialog still lists them');
  assert.ok(f.source.routeFor('role:planner'), 'and a new choice of this source can still be routed');
});

test('a daemon that answers with garbage is status error, not down', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  f.d.models = { models: 'x' };
  const snapshot = await f.source.snapshot();
  assert.equal(snapshot.status, 'error'); assert.match(snapshot.message, /unbrauchbare Antwort/);
  assert.equal(snapshot.groups.every(group => group.entries.length === 0), true);
});

test('a failed /status only removes the marks; the entries and the routes stay', async t => {
  const f = await fixtureSource(t, { baseURL: 'port', configure: d => { d.failStatus = true; } });
  const snapshot = await f.source.snapshot();
  assert.equal(snapshot.status, 'ok'); assert.equal('note' in snapshot, false);
  assert.equal(entriesOf(snapshot).size, 11);
  assert.equal([...entriesOf(snapshot).values()].some(entry => 'state' in entry), false);
});

test('a registration that fails rolls back: the previous routes and keys keep working and the status is error', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  const route = f.source.routeFor(ALPHA);
  f.ctx.llm.registerAdapter([ibProvider('omega-new-model')], new LlmAdapter());
  f.d.models.models.push({ ...structuredClone(f.d.models.models[0]), key: 'omega-new-model', display_name: 'Omega' });
  const snapshot = await f.source.snapshot({ refresh: true });
  assert.equal(snapshot.status, 'error'); assert.match(snapshot.message, /Routen/);
  assert.equal(f.keyRegistry.modelKeys().size, 16);
  assert.equal(f.keyRegistry.modelKeys().has(ibProvider('omega-new-model')), false);
  assert.throws(() => f.source.routeFor('omega-new-model'), error => error.code === 'HERMES_CATALOG_KEY');
  assert.equal(f.source.routeFor(ALPHA), route);
  await collect(f.ctx.llm.stream(f.request(route)));
  assert.equal(f.posts().at(-1)[2].model, ALPHA);
});

test('the base URL: the setting wins, then /gateway, then the documented fallback', async t => {
  const viaGateway = await fixtureSource(t);
  await viaGateway.source.snapshot();
  assert.equal(viaGateway.source.baseURL, viaGateway.d.baseURL);
  await collect(viaGateway.ctx.llm.stream(viaGateway.request(viaGateway.source.routeFor(ALPHA))));
  assert.deepEqual(viaGateway.posts().map(item => item[2].model), [ALPHA], 'the request went where /gateway said');
  const overridden = await fixtureSource(t, { baseURL: 'port', configure: d => { d.gateway = { ...GATEWAY, port: 1 }; } });
  await overridden.source.snapshot();
  assert.equal(overridden.source.baseURL, overridden.d.baseURL);
  await collect(overridden.ctx.llm.stream(overridden.request(overridden.source.routeFor(ALPHA))));
  assert.equal(overridden.posts().length, 1);
  const fallback = await fixtureSource(t, { configure: d => { d.gateway = undefined; } });
  assert.equal(fallback.source.baseURL, FALLBACK_BASE_URL); assert.equal(FALLBACK_BASE_URL, 'http://127.0.0.1:8081/v1');
  await fallback.source.snapshot();
  assert.equal(fallback.source.baseURL, FALLBACK_BASE_URL, '/gateway failed: the fallback');
  const idle = await fixtureSource(t, { configure: d => { d.gateway = { ...GATEWAY, listening: false }; } });
  await idle.source.snapshot();
  assert.equal(idle.source.baseURL, FALLBACK_BASE_URL, 'the port does not listen: the fallback');
});

test('a configured base URL must be a plain HTTP endpoint', async t => {
  for (const bad of ['ftp://host/v1', 'http://user:pw@host/v1', 'not a url'])
    await assert.rejects(async () => fixtureSource(t, { baseURL: bad }), /./, bad);
});

test('an aborted snapshot rejects; a later one works', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await assert.rejects(f.source.snapshot({ signal: AbortSignal.abort() }));
  assert.equal((await f.source.snapshot()).status, 'ok');
});

test('refreshes are serialized and a cached refresh is not installed again', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  const [a, b] = await Promise.all([f.source.snapshot(), f.source.snapshot({ refresh: true })]);
  assert.equal(a.status, 'ok'); assert.equal(b.status, 'ok');
  const route = f.source.routeFor(ALPHA);
  await f.source.snapshot();
  assert.equal(f.source.routeFor(ALPHA), route, 'the cache answered; the routes were not rebuilt');
  await f.source.snapshot({ refresh: true });
  assert.equal(f.source.routeFor(ALPHA), route, 'a forced read that says what the last one said changes nothing (a turn reads every few seconds)');
  f.d.models.roles.planner.model = BETA;
  await f.source.snapshot({ refresh: true });
  assert.notEqual(f.source.routeFor(ALPHA), route, 'a read that says something else rebuilds them');
  assert.equal(f.source.routeFor(ALPHA).provider, route.provider);
});

test('a /gateway that stops answering leaves the routes on the address of the last good read, not on the fallback', async t => {
  const f = await fixtureSource(t);
  await f.source.snapshot();
  assert.equal(f.source.baseURL, f.d.baseURL, 'the port /gateway names');
  const route = f.source.routeFor(ALPHA);
  f.d.gateway = undefined;   // /gateway answers 404 now
  f.d.models.roles.planner.model = BETA;   // something else changed, so the routes are rebuilt
  await f.source.snapshot({ refresh: true });
  assert.notEqual(f.source.routeFor(ALPHA), route);
  assert.equal(f.source.baseURL, f.d.baseURL, 'the last known address, not http://127.0.0.1:8081/v1');
});

test('dispose removes every provider and key and ends the source', async t => {
  const f = await fixtureSource(t, { baseURL: 'port' });
  await f.source.snapshot();
  f.source.dispose(); f.source.dispose();
  assert.equal(f.ctx.llm.listProviders().length, 0); assert.equal(f.keyRegistry.modelKeys().size, 0);
  assert.throws(() => f.source.routeFor(ALPHA), /disposed/);
  await assert.rejects(f.source.snapshot(), /disposed/);
});
