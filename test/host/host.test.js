// The host on the source registry (host.js): the state of protocol 2 for the fixtures of P1, the pair rules
// (`selectable`, `slots`, unchanged ids), the refresh the policy calls, and everything the host did
// before it knew sources (native selection evidence, busy rules, fork cuts, external runs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { scopeTarget } from '@deepseek-ai/dsh-scope';
import { LlmError } from '../../dsh/sdk.js';
import { RoleSelectionStore, roleSelectionDomainSpec, identityOf } from '../../selection-store.js';
import { createRoleHost } from '../../host.js';
import { createSourceRegistry } from '../../sources/registry.js';
import { ownerOf } from '../../selection-id.js';
import { fixture as nativeFixture, deferred } from '../strata-models/native-fixture.mjs';

const pair = (orchestrator = 'swift', implementer = 'coder') => ({ orchestrator, implementer });
const sha = id => createHash('sha256').update(id).digest('hex');
const ibProvider = id => 'hermesbrain-role-' + sha(id);
const cloudProvider = id => 'hermesbrain-role-cloud-' + sha(id);
const generic = { provider: 'hermesbrain', model: 'hermes-brain' };
const cloud = { provider: 'openai-codex', model: 'gpt-6-astra', reasoningEffort: 'xhigh' };
const selectionEvent = selection => ({ type: 'model/selection', data: selection });
const requestEvent = selection => ({ type: 'request/header', data: { header: { config: selection } } });
const fixtureState = async name => JSON.parse(await readFile(new URL(`../fixtures/state-${name}.json`, import.meta.url), 'utf8'));
const wire = value => JSON.parse(JSON.stringify(value));

function session(id, events = [], meta = {}) {
  const header = Object.freeze({ id, version: 2, createdAt: 1000, cwd: '/workspace', isSeeded: false, ...meta });
  return { header, firstLiveSeq: meta.firstLiveSeq ?? 0, inheritedEventCount: meta.inheritedEventCount ?? (meta.isSeeded ? meta.firstLiveSeq ?? 0 : 0),
    events, get seq() { return events.length; },
    eventAt: seq => events[seq], requestHeader: () => events.findLast(event => event.type === 'request/header')?.data.header };
}
function agent(id, selection = generic, events = [], meta = {}) {
  return { id, session: session(id, events, meta), options: { ...selection }, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    runMaintenance(task) { if (this.maintenance || this.status !== 'idle') throw new Error('native busy'); this.maintenance = true;
      return Promise.resolve().then(() => task(new AbortController().signal)).finally(() => { this.maintenance = false; }); } };
}

// ---- fake sources: the two the plugin has, with scripted answers and the id grammar of the real ones ----

const entry = (id, extra = {}) => ({ id, kind: 'model', label: id, slots: ['orchestrator', 'implementer'], selectable: true, ...extra });
const roleEntry = (name, targetKey, extra = {}) => entry(`role:${name}`, { kind: 'role', label: name, targetKey, ...extra });
const endpointEntry = (name, extra = {}) => entry(`cloud:${name}`, { kind: 'endpoint', label: name, slots: ['orchestrator'], ...extra });

/** The two sources' answers: `ib` and `cloud` are scripted statuses; `calls` and `routeCalls` record what the host asked. */
function makeWorld({ keys = ['swift', 'coder', 'other'], roles = {}, endpoints = [], hook } = {}) {
  const world = { keys, roles, endpoints, ib: { status: 'ok' }, cloud: { status: 'ok' }, hook, calls: [], routeCalls: [] };
  const ib = {
    id: 'ib', owns: id => ownerOf(id) === 'ib',
    async snapshot(options) {
      world.calls.push(options); await world.hook?.(options);
      if (world.ib.status !== 'ok') return { ...world.ib, groups: [{ id: 'ib-roles', tier: 'candidates', order: 10, entries: [] }, { id: 'ib-models', tier: 'all', order: 100, entries: [] }] };
      return { ...world.ib, groups: [
        { id: 'ib-roles', tier: 'candidates', order: 10, entries: Object.entries(world.roles).map(([name, target]) =>
          world.keys.includes(target) ? roleEntry(name, target) : roleEntry(name, target, { selectable: false, reason: 'target-missing' })) },
        { id: 'ib-models', tier: 'all', order: 100, entries: world.keys.map(key => entry(key)) }] };
    },
    routeFor(id) {
      world.routeCalls.push(['route', id]);
      const name = id.startsWith('role:') ? id.slice(5) : undefined;
      if (name ? world.roles[name] === undefined : !world.keys.includes(id)) throw new LlmError('absent route', 'HERMES_CATALOG_KEY');
      return Object.freeze({ provider: ibProvider(id), model: 'hermes-brain' });
    },
    compactRouteFor(id) { world.routeCalls.push(['compact', id]); return Object.freeze({ provider: ibProvider(id) + '-compact', model: 'hermes-brain' }); },
    compactRouteForRoute(provider, model) {
      world.routeCalls.push(['compact-route', provider, model]);
      return world.keys.some(key => ibProvider(key) === provider) && model === 'hermes-brain' ? Object.freeze({ provider: provider + '-compact', model }) : undefined;
    },
    dispose() {},
  };
  const cloudSource = {
    id: 'cloud', owns: id => ownerOf(id) === 'cloud',
    async snapshot(options) {
      world.calls.push(options);
      return { ...world.cloud, groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: world.endpoints }] };
    },
    routeFor(id) {
      if (!world.endpoints.some(item => item.id === id)) throw new LlmError('absent route', 'HERMES_CATALOG_KEY');
      return Object.freeze({ provider: cloudProvider(id), model: 'hermes-brain' });
    },
    compactRouteFor(id) { return Object.freeze({ provider: cloudProvider(id) + '-compact', model: 'hermes-brain' }); },
    compactRouteForRoute() { return undefined; },
    dispose() {},
  };
  const registry = createSourceRegistry(); registry.add(ib); registry.add(cloudSource);
  return Object.assign(world, { registry });
}

/** The world the P1 state fixtures describe: what its sources answer, so the host has only the pair fields to add. */
function worldOf(state) {
  const groupsOf = source => state.groups.filter(group => group.source === source);
  const world = makeWorld();
  const answer = source => ({ ...state.sources.find(item => item.id === source), groups: undefined });
  world.registry = createSourceRegistry();
  for (const id of ['ib', 'cloud']) {
    const { id: _id, groups: _groups, ...status } = answer(id);
    const order = { 'ib-roles': 10, endpoints: 20, 'ib-models': 100 };
    world.registry.add({ id, owns: value => ownerOf(value) === id, dispose() {}, routeFor() { throw new Error('not routed here'); },
      compactRouteFor() { throw new Error('not routed here'); }, compactRouteForRoute() { return undefined; },
      async snapshot() { return { ...status, groups: groupsOf(id).map(({ source: _source, ...group }) => ({ ...group, order: order[group.id] ?? 50 })) }; } });
  }
  return world;
}

async function fixture({ world = makeWorld(), now, refreshEveryMs, refreshTimeoutMs } = {}) {
  let value = structuredClone(roleSelectionDomainSpec.global.initial), failWrite = false;
  const writes = [], events = [], live = new Map(), cold = new Map(), parents = new Map(), projections = new Map();
  const stats = [], reads = [], effects = [], listeners = new Map(), definitions = new Map(), warnings = [];
  const domain = { global: { get: () => value, set: async next => {
    if (failWrite) throw new Error('fixture durable failure'); writes.push(next); value = structuredClone(next);
  } } };
  const store = new RoleSelectionStore(domain);
  const ctx = { agents: { get: id => live.get(id), list: () => [...live.values()], },
    subagents: { rootOf(agent) { while (parents.has(agent.id)) agent = parents.get(agent.id); return agent; } },
    sessionProjections: { async register(definition) { definitions.set(definition.key, definition); const remove = () => definitions.delete(definition.key); effects.push(remove); return { stateOf: s => projections.get(s.header.id) ?? ctx.sessionProjections.stateOf(s, definition.key), dispose: async () => remove() }; },
      stateOf(s, key) { if (key === 'modelSelection') return projections.get(s.header.id); const definition = definitions.get(key);
        if (!definition) return undefined; return s.events.reduce((state, event, seq) => definition.apply(state, { ...event, seq }), definition.init(s.header, s.inheritedEventCount)); } },
    sessionPersistence: { async stat(id) { stats.push(id); const log = cold.get(id); return log && { header: log.session, eventCount: log.events.length }; } },
    sessionQuery: { async readSession(id) { reads.push(id); const log = cold.get(id); if (!log) throw new Error('absent cold session'); return structuredClone(log); } },
    async parallel(name, id) { events.push([name, id]); },
    logger: { warn: message => warnings.push(message) },
    on(name, callback) { const callbacks = listeners.get(name) ?? new Set(); callbacks.add(callback); listeners.set(name, callbacks); return () => callbacks.delete(callback); },
    effect(register) { effects.push(register()); } };
  const host = await createRoleHost(ctx, { sources: world.registry, store, ...(now ? { now } : {}),
    ...(refreshEveryMs ? { refreshEveryMs } : {}), ...(refreshTimeoutMs ? { refreshTimeoutMs } : {}) });
  return { host, ctx, world, store, live, cold, parents, projections, writes, events, stats, reads, warnings, calls: world.calls, routeCalls: world.routeCalls,
    failWrites() { failWrite = true; },
    async lifecycle(name, parent, info) { for (const callback of listeners.get(name) ?? []) await callback.call(scopeTarget({}, parent), info); },
    async disposeHost() { for (const dispose of effects.reverse()) await dispose?.(); listeners.clear(); },
    coldSession(s) { cold.set(s.header.id, { session: s.header, inheritedEventCount: s.inheritedEventCount, events: s.events }); },
  };
}

// ---- the state of protocol 2 ----

test('get returns, for the sources of each P1 fixture, exactly that fixture', async () => {
  const names = ['roles', 'no-roles', 'ib-down', 'busy', 'no-pair', 'choice-gone', 'key-missing', 'file-broken'];
  for (const name of names) {
    const expected = await fixtureState(name);
    const f = await fixture({ world: worldOf(expected) });
    const a = agent('a'); f.live.set(a.id, a);
    if (expected.managed) {
      // Revision 3: the pair was chosen three times; the last choice is the pair the fixture holds.
      await f.store.choose(identityOf(a.session), pair('x', null), { boundarySeq: 0 });
      await f.store.choose(identityOf(a.session), pair('y', null), { boundarySeq: 0 });
      await f.store.choose(identityOf(a.session), expected.pair, { boundarySeq: 0 });
    } else if (expected.defaults !== null) await f.store.choose(undefined, expected.defaults);
    if (expected.busy) a.status = 'running';
    const state = await f.host.get(expected.managed || expected.legacy ? { sessionId: a.id } : {});
    assert.deepEqual(wire(state), expected, name);
  }
});

test('hero GET is strict, read-only and builds every field from an allowlist', async () => {
  const f = await fixture({ world: makeWorld({ roles: { planner: 'swift' }, endpoints: [endpointEntry('opus')] }) });
  const state = await f.host.get({});
  assert.deepEqual({ ...state, sources: [], groups: [] }, { managed: false, legacy: false, pair: null, defaults: null, revision: 0, busy: false, sources: [], groups: [] });
  assert.deepEqual(state.groups.map(group => [group.id, group.source, group.tier, group.entries.length]),
    [['ib-roles', 'ib', 'candidates', 1], ['endpoints', 'cloud', 'candidates', 1], ['ib-models', 'ib', 'all', 3]]);
  assert.equal(f.writes.length, 0); assert.equal(f.reads.length, 0);
  assert.equal(f.routeCalls.length, 0, 'reading controls must not resolve/invoke a model route');
  await assert.rejects(f.host.get({ sessionId: 'unknown', rogue: true }));
});

test('the serialized state carries no path, program, hint, history or credential', async () => {
  const leaks = { path: '/home/user/models/secret.gguf', program: '/usr/bin/launch', hint: 'internal hint', history: { decode_tps: 1 }, credentialRef: 'ANTHROPIC_API_KEY', apiKey: 'sk-test-0000' };
  const leaky = (id, group, extra = {}) => ({ id, owns: value => ownerOf(value) === id, dispose() {}, routeFor() {}, compactRouteFor() {}, compactRouteForRoute() {},
    async snapshot() {
      return { status: 'ok', note: 'Geladen: x', debug: '/run/user/1000/inference-brain/control.sock', socket: '/run/user/1000/control.sock',
        groups: [{ ...group, path: '/leak/group', title: 'Eigene Gruppe', hint: 'Ein Satz für eine Gruppe ohne eigenen Text.', entries: [entry(group.entries[0], { ...leaks, ...extra })] }] };
    } });
  const registry = createSourceRegistry();
  registry.add(leaky('ib', { id: 'ib-models', tier: 'all', order: 100, entries: ['swift'] }));
  registry.add(leaky('cloud', { id: 'endpoints', tier: 'candidates', order: 20, entries: ['cloud:opus'] },
    { kind: 'endpoint', selectable: false, reason: 'missing-key', keyRef: 'LAB_KEY' }));
  const f = await fixture({ world: { registry, calls: [], routeCalls: [] } });
  const state = await f.host.get({});
  const text = JSON.stringify(state);
  for (const secret of ['/home/user', '/usr/bin/launch', 'internal hint', 'decode_tps', 'credentialRef', 'ANTHROPIC_API_KEY', 'apiKey', 'sk-test', '/run/user', '/leak',
    'debug', 'socket'])
    assert.equal(text.includes(secret), false, secret);
  assert.deepEqual(state.groups.map(group => Object.keys(group).sort()), [['entries', 'hint', 'id', 'source', 'tier', 'title'], ['entries', 'hint', 'id', 'source', 'tier', 'title']],
    'a group has the fields of the protocol and no others; title and hint are the ones a source may send for a group the client has no copy for');
  assert.equal(state.groups[0].entries[0].keyRef, 'LAB_KEY', 'the NAME of a missing credential is allowed: the dialog says which key is missing');
  assert.deepEqual(Object.keys(state.sources[0]).sort(), ['id', 'note', 'status']);
});

test('the reasoning fields ride the entry allowlist; a source\'s extra fields and the wire model id never reach the state', async () => {
  const source = { id: 'cloud', owns: value => ownerOf(value) === 'cloud', dispose() {}, routeFor() {}, compactRouteFor() {}, compactRouteForRoute() { return undefined; },
    async snapshot() { return { status: 'ok', groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: [
      { id: 'cloud:mini', kind: 'endpoint', label: 'Mini', slots: ['orchestrator'], selectable: true,
        efforts: ['low', 'high'], defaultEffort: 'high', path: '/home/user/models/secret.gguf', apiKey: 'sk-test-0000', model: 'hermes-brain' }] }] }; } };
  const registry = createSourceRegistry(); registry.add(source);
  const f = await fixture({ world: { registry, calls: [], routeCalls: [] } });
  const state = await f.host.get({});
  const entry = state.groups[0].entries[0];
  assert.deepEqual(entry.efforts, ['low', 'high']);
  assert.equal(entry.defaultEffort, 'high');
  const text = JSON.stringify(state);
  for (const secret of ['/home/user', 'sk-test', 'hermes-brain']) assert.equal(text.includes(secret), false, secret);
});

test('get does not reject when a source is down, broken or throws; the others are still listed', async () => {
  const world = makeWorld({ roles: { planner: 'swift' }, endpoints: [endpointEntry('opus')] });
  world.ib = { status: 'down', message: 'Inference Brain antwortet nicht.' };
  const f = await fixture({ world });
  let state = await f.host.get({});
  assert.deepEqual(state.sources, [{ id: 'ib', status: 'down', message: 'Inference Brain antwortet nicht.' }, { id: 'cloud', status: 'ok' }]);
  assert.deepEqual(state.groups.find(group => group.id === 'endpoints').entries.map(item => item.id), ['cloud:opus']);
  assert.deepEqual(state.groups.find(group => group.id === 'ib-roles').entries, []);
  world.ib = { status: 'ok' }; world.cloud = { status: 'error', message: 'model-endpoints.yaml enthält einen Fehler: endpoints[0].label: fehlt.' };
  state = await f.host.get({});
  assert.equal(state.sources[1].status, 'error');
  assert.equal(state.groups.find(group => group.id === 'ib-roles').entries.length, 1, 'the daemon\'s roles are listed while the file is broken');
  world.cloud = { status: 'ok' }; world.hook = () => { throw new Error('boom /secret/path'); };
  state = await f.host.get({});
  assert.equal(state.sources[0].status, 'error', 'a source that throws is an error status, not a rejection');
  assert.equal(JSON.stringify(state).includes('/secret/path'), false);
  assert.equal(state.groups.find(group => group.id === 'endpoints').entries.length, 1);
});

test('get asks every source for a fresh read; an abort is the only rejection', async () => {
  const f = await fixture();
  await f.host.get({});
  assert.deepEqual(f.calls.map(options => options.refresh), [true, true], 'an edited endpoints file and a re-pointed role show when the dialog opens');
  const cancel = new AbortController(); cancel.abort();
  await assert.rejects(f.host.get({}, { signal: cancel.signal }), error => error.code === 'aborted');
  assert.equal(f.calls.length, 2, 'a cancelled read touches no source');
  const slow = new AbortController(); f.world.hook = async () => { slow.abort(); };
  await assert.rejects(f.host.get({}, { signal: slow.signal }), error => error.code === 'aborted');
});

// ---- the pair rules ----

test('set takes a role, a model and an endpoint where the entry lists the slot, and saves defaults with the pair', async () => {
  const world = makeWorld({ roles: { planner: 'swift', coder: 'coder' },
    endpoints: [endpointEntry('opus'), endpointEntry('lab-coder', { slots: ['orchestrator', 'implementer'] })] });
  const f = await fixture({ world });
  const a = agent('a'); f.live.set(a.id, a); f.live.get('a').session.events.push(selectionEvent(generic));
  let state = await f.host.set({ sessionId: a.id, pair: pair('role:planner', 'role:coder'), expectedRevision: 0 });
  assert.deepEqual(state.pair, pair('role:planner', 'role:coder'));
  assert.deepEqual(state.defaults, pair('role:planner', 'role:coder'));
  state = await f.host.set({ sessionId: a.id, pair: pair('cloud:opus', 'cloud:lab-coder'), expectedRevision: 1 });
  assert.deepEqual(state.pair, pair('cloud:opus', 'cloud:lab-coder'), 'a declared endpoint whose slots allow it is an Implementer');
  state = await f.host.set({ sessionId: a.id, pair: pair('swift', null), expectedRevision: 2 });
  assert.equal(state.revision, 3); assert.deepEqual(state.pair, pair('swift', null));
});

test('an endpoint that does not list the slot is refused with slot-not-allowed, also when the pair already holds it', async () => {
  const world = makeWorld({ roles: { planner: 'swift' }, endpoints: [endpointEntry('opus')] });
  const f = await fixture({ world });
  const a = agent('a'); f.live.set(a.id, a);
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair('role:planner', 'cloud:opus') }), error => error.code === 'slot-not-allowed');
  await assert.rejects(f.host.set({ pair: pair('swift', 'cloud:opus') }), error => error.code === 'slot-not-allowed');
  assert.equal(f.writes.length, 0);
  await f.store.choose(identityOf(a.session), pair('swift', 'cloud:opus'), { boundarySeq: 0 });
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair('other', 'cloud:opus'), expectedRevision: 1 }), error => error.code === 'slot-not-allowed',
    'a declaration that changed does not stay valid in the slot it no longer lists');
});

test('an entry that cannot be chosen is refused with its reason; the same id stays valid when the pair already holds it', async () => {
  const world = makeWorld({ roles: { planner: 'swift', gone: 'missing-model' },
    endpoints: [endpointEntry('opus', { selectable: false, reason: 'missing-key', keyRef: 'ANTHROPIC_API_KEY' })] });
  world.roles.moded = 'coder';
  const f = await fixture({ world });
  const original = world.registry.snapshot.bind(world.registry);
  world.registry.snapshot = async options => { const snapshot = await original(options);
    const mode = snapshot.entries.get('role:moded'); Object.assign(mode, { selectable: false, reason: 'mode-unsupported', mode: 'thinking' }); return snapshot; };
  const a = agent('a'); f.live.set(a.id, a);
  for (const [id, reason] of [['cloud:opus', /credential/], ['role:moded', /runtime mode/], ['role:gone', /no longer in the catalog/]]) {
    await assert.rejects(f.host.set({ sessionId: a.id, pair: pair(id, null) }), error => error.code === 'unavailable-model' && reason.test(error.message), id);
  }
  assert.equal(f.writes.length, 0);
  await f.store.choose(identityOf(a.session), pair('cloud:opus', 'role:gone'), { boundarySeq: 0 });
  const state = await f.host.set({ sessionId: a.id, pair: pair('cloud:opus', 'role:planner'), expectedRevision: 1 });
  assert.deepEqual(state.pair, pair('cloud:opus', 'role:planner'), 'the key-less endpoint is unchanged and stays; the other slot is repaired');
});

test('an unchanged id that no source lists any more stays; a new one is refused', async () => {
  const f = await fixture({ world: makeWorld({ roles: { planner: 'swift' } }) });
  const a = agent('a'); f.live.set(a.id, a);
  await f.store.choose(identityOf(a.session), pair('role:deleted', null), { boundarySeq: 0 });
  const state = await f.host.set({ sessionId: a.id, pair: pair('role:deleted', 'role:planner'), expectedRevision: 1 });
  assert.deepEqual(state.pair, pair('role:deleted', 'role:planner'));
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair('role:deleted', 'role:other'), expectedRevision: 2 }), error => error.code === 'unavailable-model');
  await assert.rejects(f.host.set({ pair: pair('not a selection id', null) }), error => error.code === 'unavailable-model');
  assert.equal(f.store.read(identityOf(a.session)).revision, 2);
});

test('a pair with reasoning levels saves and reads back in the conversation and in the new-session defaults', async () => {
  const world = makeWorld({ endpoints: [
    endpointEntry('mini-orch', { slots: ['orchestrator'], efforts: ['low', 'high'], defaultEffort: 'high' }),
    endpointEntry('mini-impl', { slots: ['implementer'], efforts: ['low', 'high'], defaultEffort: 'high' })] });
  const f = await fixture({ world });
  const a = agent('a'); f.live.set(a.id, a);
  const leveled = { orchestrator: 'cloud:mini-orch', implementer: 'cloud:mini-impl', efforts: { orchestrator: 'high', implementer: 'low' } };
  const state = await f.host.set({ sessionId: a.id, pair: leveled, expectedRevision: 0 });
  assert.deepEqual(state.pair, leveled);
  assert.deepEqual(state.defaults, leveled, 'the start-screen defaults carry the levels too');
  const text = JSON.stringify(state);
  for (const secret of ['hermes-brain', 'hermesbrain-role', '/workspace']) assert.equal(text.includes(secret), false, secret);
  assert.deepEqual((await f.host.get({ sessionId: a.id })).pair, leveled, 'the conversation reads its saved levels back');
  assert.deepEqual((await f.host.get({})).defaults, leveled);
  const fresh = await f.host.set({ pair: { orchestrator: 'cloud:mini-orch', implementer: null, efforts: { orchestrator: 'low' } } });
  assert.deepEqual(fresh.defaults, { orchestrator: 'cloud:mini-orch', implementer: null, efforts: { orchestrator: 'low' } });
});

test('a level the entry does not offer, or a level for an empty slot, is refused with unavailable-effort', async () => {
  const world = makeWorld({ endpoints: [endpointEntry('mini', { slots: ['orchestrator', 'implementer'], efforts: ['low', 'high'], defaultEffort: 'high' })] });
  const f = await fixture({ world });
  const a = agent('a'); f.live.set(a.id, a);
  await assert.rejects(f.host.set({ sessionId: a.id, pair: { orchestrator: 'cloud:mini', implementer: null, efforts: { orchestrator: 'xhigh' } } }),
    error => error.code === 'unavailable-effort' && /not offered by the entry/.test(error.message));
  await assert.rejects(f.host.set({ sessionId: a.id, pair: { orchestrator: 'cloud:mini', implementer: null, efforts: { implementer: 'high' } } }),
    error => error.code === 'unavailable-effort');
  await assert.rejects(f.host.set({ pair: { orchestrator: 'cloud:mini', implementer: null, efforts: { orchestrator: 'medium' } } }),
    error => error.code === 'unavailable-effort', 'the same rule guards the defaults-only path');
  assert.equal(f.writes.length, 0, 'a refused level writes nothing');
});

test('an unchanged level that can no longer be checked stays while the other slot is repaired; a changed one is refused', async () => {
  const world = makeWorld({ roles: { planner: 'swift' },
    endpoints: [endpointEntry('mini', { slots: ['orchestrator'], efforts: ['low', 'high'], defaultEffort: 'high' })] });
  const f = await fixture({ world });
  const a = agent('a'); f.live.set(a.id, a);
  await f.store.choose(identityOf(a.session), { orchestrator: 'cloud:mini', implementer: null, efforts: { orchestrator: 'high' } }, { boundarySeq: 0 });
  const original = world.registry.snapshot.bind(world.registry);
  world.registry.snapshot = async options => { const snapshot = await original(options);
    const entry = snapshot.entries.get('cloud:mini'); entry.efforts = ['low']; entry.defaultEffort = 'low'; return snapshot; };
  const state = await f.host.set({ sessionId: a.id, pair: { orchestrator: 'cloud:mini', implementer: 'role:planner', efforts: { orchestrator: 'high' } }, expectedRevision: 1 });
  assert.deepEqual(state.pair, { orchestrator: 'cloud:mini', implementer: 'role:planner', efforts: { orchestrator: 'high' } },
    'the unchanged stale level stays and the Implementer is repaired');
  await assert.rejects(f.host.set({ sessionId: a.id, pair: { orchestrator: 'cloud:mini', implementer: 'role:planner', efforts: { orchestrator: 'medium' } }, expectedRevision: 2 }),
    error => error.code === 'unavailable-effort', 'a changed level the entry does not offer is refused');
});

test('with Inference Brain down a new choice of it is refused and says so, while the rest can still be saved', async () => {
  const world = makeWorld({ roles: { planner: 'swift', coder: 'coder' }, endpoints: [endpointEntry('opus')] });
  const f = await fixture({ world });
  const a = agent('a'); f.live.set(a.id, a);
  await f.store.choose(identityOf(a.session), pair('role:planner', 'role:coder'), { boundarySeq: 0 });
  world.ib = { status: 'down', message: 'Inference Brain antwortet nicht.' };
  assert.deepEqual((await f.host.set({ pair: pair('cloud:opus', null) })).defaults, pair('cloud:opus', null), 'an endpoint alone as the default needs no daemon');
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair('role:planner', 'role:other'), expectedRevision: 1 }),
    error => error.code === 'unavailable-model' && /does not answer/.test(error.message));
  const state = await f.host.set({ sessionId: a.id, pair: pair('cloud:opus', 'role:coder'), expectedRevision: 1 });
  assert.deepEqual(state.pair, pair('cloud:opus', 'role:coder'), 'the unchanged Implementer needs no answer of the daemon');
  assert.equal(state.sources[0].status, 'down');
  world.cloud = { status: 'error', message: 'model-endpoints.yaml enthält einen Fehler.' };
  await assert.rejects(f.host.set({ pair: pair('cloud:other', null) }), error => error.code === 'unavailable-model' && /does not answer/.test(error.message),
    'the same for a source whose file is broken');
});

// ---- what the host did before sources: native selection evidence, busy rules, forks, external runs ----

test('hero SET persists only explicit defaults, and fresh cloud roots snapshot them independently', async () => {
  const f = await fixture();
  const saved = await f.host.set({ pair: pair('swift', null) });
  assert.deepEqual(saved.pair, pair('swift', null));
  assert.deepEqual(saved.defaults, pair('swift', null));
  assert.equal(saved.managed, false);
  const fresh = agent('fresh', cloud); f.live.set(fresh.id, fresh);
  const record = await f.host.ensureForAgent(fresh, 'startup');
  assert.deepEqual(record.pair, pair('swift', null));
  assert.deepEqual(f.host.recordFor(fresh).pair, pair('swift', null));
  assert.equal(f.host.isRoleModeFor(fresh), false, 'snapshotting defaults must not take over a cloud choice');
  assert.equal(f.calls.length, 2, 'startup persistence itself never contacts a source: the two reads belong to the set');
  assert.equal((await f.host.ensureForAgent(fresh, 'startup')).revision, 1, 'duplicate listeners are idempotent');
});

test('proven startup captures public initial native default despite permission/cwd setup events, while resume never reads today default', async () => {
  const f = await fixture(); let selected = generic, defaultReads = 0;
  f.ctx.agentDefaultModel = { currentSelection() { defaultReads++; return selected; } };
  await f.store.choose(undefined, pair('swift', null));
  const setupEvents = [{ type: 'fixture/permission', data: {} }, { type: 'fixture/cwd', data: {} }];
  const fresh = agent('fresh-with-setup', cloud, setupEvents); f.live.set(fresh.id, fresh);
  await f.host.ensureForAgent(fresh, 'startup');
  assert.deepEqual(f.host.nativeSelectionFor(fresh), generic, 'actual public default, not a stale fixed preset option, is the initial intent');
  assert.equal(f.host.isRoleModeFor(fresh), true);
  selected = cloud;
  await f.host.ensureForAgent(fresh, 'startup');
  assert.deepEqual(f.host.nativeSelectionFor(fresh), generic, 'duplicate startup hooks cannot recapture a newer deployment default');
  const historical = agent('old-with-setup', generic, [...setupEvents]);
  await f.host.ensureForAgent(historical, 'resume');
  assert.equal(f.host.nativeSelectionFor(historical), undefined);
  assert.equal(defaultReads, 1);
  fresh.session.events.push(selectionEvent(cloud));
  assert.deepEqual(f.host.nativeSelectionFor(fresh), cloud, 'durable pending selection always supersedes initial intent');
});

test('legacy reads/resume never infer pairs or adopt today defaults, and children stay unmanaged', async () => {
  const f = await fixture();
  await f.store.choose(undefined, pair('other', null));
  const old = agent('old', generic, [requestEvent(generic)]); f.live.set(old.id, old);
  const before = f.writes.length;
  const state = await f.host.get({ sessionId: old.id });
  assert.equal(state.managed, false); assert.equal(state.legacy, true); assert.equal(state.pair, null);
  assert.deepEqual(state.defaults, pair('other', null));
  assert.equal(await f.host.ensureForAgent(old, 'resume'), undefined);
  assert.equal(await f.host.ensureForAgent(agent('unknown'), 'unknown'), undefined);
  assert.equal(await f.host.ensureForAgent(agent('replayed-startup', generic, [requestEvent(generic)], { firstLiveSeq: 1 }), 'startup'), undefined,
    'source startup alone must not turn a replayed constructor into a new default-owning conversation');
  const child = agent('child', generic, [], { origin: 'subagent', delegationDepth: 1 }); f.live.set(child.id, child);
  assert.equal(await f.host.ensureForAgent(child, 'startup'), undefined);
  await assert.rejects(f.host.set({ sessionId: child.id, pair: pair() }), error => error.code === 'child-session');
  assert.equal(f.writes.length, before);
});

test('native selection precedence uses pending projection then latest durable evidence, never a stale fixed pin', async () => {
  const f = await fixture();
  const a = agent('a', { provider: 'hermesbrain-fixed-pin', model: 'hermes-brain' }, [requestEvent({ provider: ibProvider('swift'), model: 'hermes-brain' })]);
  f.projections.set(a.id, { pending: cloud, lastUsed: generic });
  assert.deepEqual(f.host.nativeSelectionFor(a), cloud); assert.equal(f.host.isRoleModeFor(a), false);
  f.projections.set(a.id, { pending: generic, lastUsed: cloud });
  assert.deepEqual(f.host.nativeSelectionFor(a), generic); assert.equal(f.host.isRoleModeFor(a), true);
  f.projections.delete(a.id);
  a.session.events.push(selectionEvent(cloud));
  assert.deepEqual(f.host.nativeSelectionFor(a), cloud); assert.equal(f.host.isRoleModeFor(a), false);
  a.session.events.push(requestEvent(cloud));
  a.session.events.push(requestEvent({ ...generic, provider: 'hermes-brain', reasoningEffort: 'medium' }));
  assert.deepEqual(f.host.nativeSelectionFor(a), { ...generic, provider: 'hermes-brain', reasoningEffort: 'medium' });
  assert.equal(f.host.isRoleModeFor(a), true);
  assert.equal(f.host.isRoleModeFor(agent('spoof', { provider: 'hermesbrain-role-made-up', model: 'hermes-brain' })), false);
  assert.equal(f.host.isRoleModeFor(agent('wrong-model', { provider: ibProvider('swift'), model: 'other' })), false);
  assert.equal(f.host.isRoleModeFor(agent('endpoint-route', { provider: cloudProvider('cloud:opus'), model: 'hermes-brain' })), true,
    'a route of a declared endpoint is one of the plugin\'s own routes too');
});

test('fallback and cold evidence preserve pending intents until an exactly matching request consumes them', async () => {
  const f = await fixture();
  const a = agent('pending', cloud, [selectionEvent(generic), requestEvent(cloud)]);
  assert.deepEqual(f.host.nativeSelectionFor(a), generic);
  assert.equal(f.host.isRoleModeFor(a), true, 'mismatched headers must not consume the pending Hermes intent');
  f.coldSession(a.session);
  assert.equal((await f.host.set({ sessionId: a.id, pair: pair('swift', null) })).managed, true);
  a.session.events.push(requestEvent(generic), requestEvent(cloud));
  assert.deepEqual(f.host.nativeSelectionFor(a), cloud, 'a consumed old intent must not revive after a later cloud request');
  const effort = agent('effort', cloud, [selectionEvent({ ...generic, reasoningEffort: 'xhigh' }), requestEvent(generic)]);
  assert.deepEqual(f.host.nativeSelectionFor(effort), { ...generic, reasoningEffort: 'xhigh' }, 'effort must match for consumption too');
});

test('host consumes registered native projections without deprecated event reads or old-option inference', async () => {
  const f = await fixture();
  const a = agent('no-direct-events', cloud, [selectionEvent(generic), requestEvent(cloud)]);
  a.session.eventAt = () => { throw new Error('Deprecated live event read must not run'); };
  assert.deepEqual(f.host.nativeSelectionFor(a), generic);
  const old = agent('old-no-model-evidence', generic, [{ type: 'fixture/history', data: {} }]);
  assert.equal(f.host.nativeSelectionFor(old), undefined, 'existing history without selection evidence must remain unknown');
  assert.equal(f.host.isRoleModeFor(old), false);
});

test('live explicit selection saves pair/default atomically and emits only after durable success', async () => {
  const f = await fixture(); const a = agent('a', cloud, [selectionEvent(generic)]); f.live.set(a.id, a);
  const state = await f.host.set({ sessionId: a.id, pair: pair('swift', null), expectedRevision: 0 });
  assert.equal(state.managed, true); assert.equal(state.legacy, false); assert.equal(state.revision, 1);
  assert.deepEqual(state.pair, pair('swift', null)); assert.deepEqual(state.defaults, pair('swift', null));
  assert.deepEqual(f.events, [['hermes-roles/changed', a.id]]);
  assert.deepEqual(a.session.events, [selectionEvent(generic)], 'host does not append model intents or request events');
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair('other'), expectedRevision: 0 }), error => error.code === 'revision-conflict');
  assert.equal(f.writes.length, 1); assert.equal(f.events.length, 1);
});

test('native gates reject edits including a native switch while the sources are being read', async () => {
  let a, switched = false;
  const f = await fixture({ world: makeWorld({ hook: async () => { if (switched) a.session.events.push(selectionEvent(cloud)); } }) });
  a = agent('a'); f.live.set(a.id, a); await f.host.ensureForAgent(a, 'startup');
  await f.store.choose(undefined, pair('other', null));
  a.session.events.push(selectionEvent(cloud));
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'native-selection-changed');
  a.session.events.push(selectionEvent(generic)); switched = true;
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'native-selection-changed');
  assert.equal(f.host.recordFor(a), undefined); assert.deepEqual(f.store.defaults(), pair('other', null));
  assert.equal(f.events.length, 0);
});

test('busy roots, waking work, active owned descendants and native maintenance reject without saving', async () => {
  const f = await fixture(), a = agent('a'); f.live.set(a.id, a);
  a.status = 'running';
  assert.equal((await f.host.get({ sessionId: a.id })).busy, true);
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'busy');
  a.status = 'idle'; a.inbox.nextTurn.push({ id: 'pending' });
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'busy');
  a.inbox.nextTurn.length = 0;
  const child = agent('child', generic, [], { origin: 'subagent', delegationDepth: 1 }); child.status = 'running';
  f.live.set(child.id, child); f.parents.set(child.id, a);
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'busy');
  child.status = 'idle'; a.maintenance = true;
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'busy');
  a.maintenance = false;
  const independentFork = agent('fork', generic, [], { parentSession: a.id, isSeeded: true, firstLiveSeq: 2 }); independentFork.status = 'running';
  f.live.set(independentFork.id, independentFork);
  await f.host.set({ sessionId: a.id, pair: pair() });
  assert.equal(f.writes.length, 1, 'idle residents and independent fork lineage are not active ownership work');
});

test('cold explicit adoption reads exact native evidence without resume/wake', async () => {
  const f = await fixture();
  const cold = session('cold', [requestEvent(cloud), selectionEvent(generic)]); f.coldSession(cold);
  const state = await f.host.set({ sessionId: 'cold', pair: pair('swift', null), expectedRevision: 0 });
  assert.equal(state.revision, 1); assert.deepEqual(state.pair, pair('swift', null));
  assert.equal(f.live.size, 0); assert.deepEqual(f.reads, ['cold']);
  assert.deepEqual(f.store.read(identityOf(cold)).history[0].boundarySeq, 2);
  f.coldSession(session('cold-cloud', [requestEvent(generic), selectionEvent(cloud)]));
  await assert.rejects(f.host.set({ sessionId: 'cold-cloud', pair: pair() }), error => error.code === 'native-selection-changed');
  assert.equal(f.store.read(identityOf(session('cold-cloud'))), undefined);
});

test('cold seeded reads preserve exact saved identity and never rewrite its pair', async () => {
  const f = await fixture();
  const cold = session('seeded', [requestEvent(generic), ...Array.from({ length: 6 }, () => ({ type: 'fixture/inherited', data: {} }))],
    { isSeeded: true, parentSession: 'parent', firstLiveSeq: 7 });
  f.coldSession(cold);
  await f.store.choose(identityOf(cold), pair('swift', null), { boundarySeq: 7 });
  await f.store.choose(undefined, pair('other', 'coder')); const before = f.writes.length;
  const state = await f.host.get({ sessionId: cold.header.id });
  assert.equal(state.managed, true); assert.deepEqual(state.pair, pair('swift', null));
  assert.deepEqual(state.defaults, pair('other', 'coder')); assert.equal(f.writes.length, before);
});

test('fresh seeded forks inherit the exact parent cut and resume/unknown never invent it', async () => {
  const f = await fixture();
  const parent = agent('parent'); f.live.set(parent.id, parent);
  await f.store.choose(identityOf(parent.session), pair('swift', null), { boundarySeq: 0 });
  await f.store.choose(identityOf(parent.session), pair('coder', null), { boundarySeq: 5 });
  await f.store.choose(identityOf(parent.session), pair('other', null), { boundarySeq: 12 });
  const fork = agent('fork', generic, [], { isSeeded: true, parentSession: parent.id, firstLiveSeq: 7 }); f.live.set(fork.id, fork);
  assert.deepEqual((await f.host.ensureForAgent(fork, 'startup')).pair, pair('coder', null));
  assert.deepEqual(f.store.defaults(), pair('other', null));
  const resumed = agent('resumed', generic, [], { isSeeded: true, parentSession: parent.id, firstLiveSeq: 7 });
  assert.equal(await f.host.ensureForAgent(resumed, 'resume'), undefined);
  const missing = agent('missing', generic, [], { isSeeded: true, parentSession: 'absent', firstLiveSeq: 7 });
  assert.equal(await f.host.ensureForAgent(missing, 'startup'), undefined);
});

test('unchanged orphan fields remain saved when another role changes, but newly selected orphan keys reject', async () => {
  const f = await fixture(), a = agent('a', { provider: ibProvider('gone'), model: 'hermes-brain' });
  f.live.set(a.id, a);
  await f.store.choose(identityOf(a.session), pair('gone', null), { boundarySeq: 0 });
  const state = await f.host.set({ sessionId: a.id, pair: pair('gone', 'coder'), expectedRevision: 1 });
  assert.deepEqual(state.pair, pair('gone', 'coder')); assert.deepEqual(state.defaults, pair('gone', 'coder'));
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair('gone', 'new-missing'), expectedRevision: 2 }), error => error.code === 'unavailable-model');
  await assert.rejects(f.host.set({ pair: pair('new-missing-head', null) }), error => error.code === 'unavailable-model');
  assert.equal(f.store.read(identityOf(a.session)).revision, 2);
});

test('hero repairs two saved orphan defaults one field at a time without rewriting session history', async () => {
  const f = await fixture(), historical = agent('historical-default-repair');
  await f.store.choose(identityOf(historical.session), pair('other', null), { boundarySeq: 0 });
  const original = f.store.read(identityOf(historical.session));
  await f.store.choose(undefined, pair('missing-head', 'missing-worker'));
  const first = await f.host.set({ pair: pair('swift', 'missing-worker') });
  assert.deepEqual(first.defaults, pair('swift', 'missing-worker'), 'unchanged old orphan field stays repairable');
  const repaired = await f.host.set({ pair: pair('swift', null) });
  assert.deepEqual(repaired.defaults, pair('swift', null));
  await assert.rejects(f.host.set({ pair: pair('swift', 'new-missing-worker') }), error => error.code === 'unavailable-model');
  await assert.rejects(f.host.set({ pair: pair('new-missing-head', null) }), error => error.code === 'unavailable-model');
  assert.deepEqual(f.store.defaults(), pair('swift', null));
  assert.deepEqual(f.store.read(identityOf(historical.session)), original, 'hero repair does not alter existing sessions or their history');
});

test('cancellation and durable failures do not save or emit an adoption event', async () => {
  const f = await fixture(), a = agent('a'); f.live.set(a.id, a);
  const cancel = new AbortController(); cancel.abort();
  await assert.rejects(f.host.get({}, { signal: cancel.signal }), error => error.code === 'aborted');
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }, { signal: cancel.signal }), error => error.code === 'aborted');
  assert.equal(f.calls.length, 0);
  f.failWrites();
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), /fixture durable failure/);
  assert.equal(f.events.length, 0); assert.equal(f.store.defaults(), null); assert.equal(f.host.recordFor(a), undefined);
});

test('route and compaction accessors go to the registry exactly, without load, fallback or selection writes', async () => {
  const f = await fixture({ world: makeWorld({ roles: { planner: 'swift' }, endpoints: [endpointEntry('opus')] }) });
  assert.deepEqual(f.host.routeFor('swift'), { provider: ibProvider('swift'), model: 'hermes-brain' });
  assert.deepEqual(f.host.routeFor('role:planner'), { provider: ibProvider('role:planner'), model: 'hermes-brain' });
  assert.deepEqual(f.host.routeFor('cloud:opus'), { provider: cloudProvider('cloud:opus'), model: 'hermes-brain' });
  assert.deepEqual(f.host.compactRouteFor('swift'), { provider: ibProvider('swift') + '-compact', model: 'hermes-brain' });
  assert.deepEqual(f.host.compactRouteForRoute(ibProvider('swift'), 'hermes-brain'), { provider: ibProvider('swift') + '-compact', model: 'hermes-brain' });
  assert.equal(f.host.compactRouteForRoute('openai-codex', 'gpt-6-astra'), undefined, 'a native provider has no compact sibling');
  assert.throws(() => f.host.routeFor('role:deleted'), error => error.code === 'HERMES_CATALOG_KEY');
  assert.throws(() => f.host.routeFor('lab:unknown-source'), error => error.code === 'HERMES_CATALOG_KEY');
  assert.throws(() => f.host.compactRouteForRoute('hermesbrain-role-' + sha('stale'), 'hermes-brain'), error => error.code === 'HERMES_CATALOG_KEY',
    'a provider of ours that no source knows any more is refused, never substituted');
  assert.equal(f.writes.length, 0); assert.equal(f.calls.length, 0);
});

test('external lifecycle blocks session edits until its exact run ends while hero defaults remain editable', async () => {
  const f = await fixture(), a = agent('a'); f.live.set(a.id, a);
  const first = { runId: 'external-1', id: 'external-child', provider: 'fixture-external', local: false };
  await f.lifecycle('subagent/start', a, first);
  assert.equal((await f.host.get({ sessionId: a.id })).busy, true);
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'busy');
  assert.equal(f.writes.length, 0);
  await f.host.set({ pair: pair('other', null) });
  await f.lifecycle('subagent/end', a, { ...first, runId: 'unrelated-old-run', stopReason: 'completed' });
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'busy');
  await f.lifecycle('subagent/end', a, { ...first, stopReason: 'completed' });
  assert.equal((await f.host.get({ sessionId: a.id })).busy, false);
  await f.host.set({ sessionId: a.id, pair: pair(), expectedRevision: 0 });
  assert.equal(f.store.read(identityOf(a.session)).revision, 1);
});

test('external runs under owned descendants block their root, disposal and host unload release only exact ownership', async () => {
  const f = await fixture(), a = agent('a'), child = agent('child');
  f.live.set(a.id, a); f.live.set(child.id, child); f.parents.set(child.id, a);
  const info = { runId: 'nested-run', id: 'external-child', provider: 'fixture-external', local: false };
  await f.lifecycle('subagent/start', child, info);
  await assert.rejects(f.host.set({ sessionId: a.id, pair: pair() }), error => error.code === 'busy');
  await f.lifecycle('agent/disposed', undefined, { agent: child }); f.live.delete(child.id);
  await f.host.set({ sessionId: a.id, pair: pair() });
  await f.lifecycle('subagent/start', a, { ...info, runId: 'root-run' });
  await f.disposeHost();
  assert.equal((await f.host.get({ sessionId: a.id })).busy, false);
});

test('real native external activation stays busy through resource teardown and performs no model requests', async () => {
  const f = await nativeFixture({ pin: false, includeSubagent: false, parentProgram: () => [] });
  const result = deferred(), cleanup = deferred(), disposing = deferred();
  let activation;
  try {
    const resources = await fixture();
    const host = await createRoleHost(f.ctx, { sources: resources.world.registry, store: resources.store });
    const parent = await f.agent('native-external-parent', generic);
    parent.session.append('model/selection', generic); // Explicit native intent, metadata only.
    f.ctx.subagents.registerProvider({ name: 'fixture-external', capabilities: {},
      async start() { return { id: 'native-external-child', result: result.promise,
        async dispose() { disposing.resolve(); await cleanup.promise; } }; } });
    activation = await f.ctx.subagents.startActivation({ provider: 'fixture-external', label: 'Fixture external', delivery: 'caller',
      parent, prompt: [{ type: 'text', text: 'Fixture only.' }], signal: new AbortController().signal });
    assert.equal(f.ctx.agents.get(activation.childId), undefined, 'external activation owns no local agent');
    assert.equal((await host.get({ sessionId: parent.id })).busy, true);
    await assert.rejects(host.set({ sessionId: parent.id, pair: pair() }), error => error.code === 'busy');
    result.resolve({ stopReason: 'completed', output: [] }); await disposing.promise;
    assert.equal((await host.get({ sessionId: parent.id })).busy, true, 'accepted external cleanup is part of its activation lifetime');
    cleanup.resolve(); await activation.result;
    assert.equal((await host.get({ sessionId: parent.id })).busy, false);
    await host.set({ sessionId: parent.id, pair: pair('swift', null), expectedRevision: 0 });
    assert.equal(resources.store.read(identityOf(parent.session)).revision, 1);
    assert.equal(f.adapter.requests.length, 0);
  } finally { result.resolve({ stopReason: 'completed', output: [] }); cleanup.resolve(); await activation?.dispose(); await f.dispose(); }
});

test('actual native startup with setup metadata captures its public initial default before the first model request', async () => {
  const f = await nativeFixture({ pin: false, includeSubagent: false, parentProgram: () => [] });
  try {
    const hostCtx = f.ctx.isolate('agentDefaultModel');
    hostCtx.provide('agentDefaultModel', { currentSelection: () => generic });
    const resources = await fixture(); await resources.store.choose(undefined, pair('swift', null));
    const host = await createRoleHost(hostCtx, { sources: resources.world.registry, store: resources.store });
    f.ctx.on('agent/created', ({ agent, source }) => host.ensureForAgent(agent, source));
    const handle = await f.ctx.agents.create({ sessionId: 'native-startup-default', agentOptions: cloud,
      setup(_agentCtx, agent) { agent.session.append('working-directory/change', { cwd: f.root }); } });
    f.handles.push(handle);
    assert.equal(handle.agent.session.firstLiveSeq, 0);
    assert.ok(handle.agent.session.seq > 0, 'real unpublished setup appended metadata before created hooks');
    assert.deepEqual(host.recordFor(handle.agent).pair, pair('swift', null));
    assert.deepEqual(host.nativeSelectionFor(handle.agent), generic);
    assert.equal(host.isRoleModeFor(handle.agent), true);
    assert.equal(f.adapter.requests.length, 0, 'setup/default snapshots are model-free');
  } finally { await f.dispose(); }
});

// ---- the refresh the policy calls (D22) ----

test('refresh reads the sources forced when the last read is 3 s old, and the forced reads of the dialog count', async () => {
  let clock = 1_000_000;
  const f = await fixture({ now: () => clock });
  await f.host.refresh();
  assert.deepEqual(f.calls.map(options => options.refresh), [true, true], 'one forced read of both sources');
  clock += 2_999; await f.host.refresh();
  assert.equal(f.calls.length, 2, 'turns within 3 s share that read');
  clock += 1; await f.host.refresh();
  assert.equal(f.calls.length, 4, 'a turn 3 s after the read reads again: a role re-pointed meanwhile is seen by it');
  clock += 10_000; await f.host.refresh();
  assert.equal(f.calls.length, 6, 'and so does every later turn (a re-pointed role is not kept for 30 s)');
  await f.host.get({}); assert.equal(f.calls.length, 8);
  clock += 2_000; await f.host.refresh();
  assert.equal(f.calls.length, 8, 'the read of the dialog is the refresh of the next turn');
});

test('refresh calls in flight share one read, and a failed read holds the next attempt back for 30 s', async () => {
  let clock = 5_000, release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture({ now: () => clock, world: makeWorld({ hook: () => gate }) });
  const first = f.host.refresh(), second = f.host.refresh();
  assert.equal(first, second, 'the same promise');
  release(); await first;
  assert.equal(f.calls.length, 2);
  const failing = await fixture({ now: () => clock, world: makeWorld({ hook: () => { throw new Error('socket exploded'); } }) });
  await failing.host.refresh();
  assert.equal(failing.warnings.length, 0, 'a source that throws is a status of that source; the refresh itself did not fail');
  failing.world.registry.snapshot = async () => { throw new Error('registry exploded'); };
  clock += 30_000; await failing.host.refresh();
  assert.equal(failing.warnings.length, 1); assert.match(failing.warnings[0], /last state stays in force/);
  assert.equal(failing.warnings[0].includes('exploded'), false, 'the cause is not in the log line');
  clock += 29_999; await failing.host.refresh();
  assert.equal(failing.warnings.length, 1, 'the failed read holds the next attempt back: none within 30 s, so a daemon that hangs costs one wait');
  clock += 1; await failing.host.refresh();
  assert.equal(failing.warnings.length, 2, 'and one at 30 s');
  let reads = 0;
  failing.world.registry.snapshot = async () => { reads++; return { sources: [], groups: [], entries: new Map() }; };
  clock += 30_000; await failing.host.refresh();
  assert.equal(reads, 1);
  clock += 2_999; await failing.host.refresh();
  assert.equal(reads, 1);
  clock += 1; await failing.host.refresh();
  assert.equal(reads, 2, 'a read that worked holds the next one back for 3 s again, not for 30');
});

test('refresh never waits longer than its time limit and keeps the last state', async () => {
  const world = makeWorld({ roles: { planner: 'swift' } });
  let clock = 1_000;
  const f = await fixture({ world, refreshTimeoutMs: 40, now: () => clock });
  const before = (await f.host.get({})).groups[0].entries.map(item => item.id);
  world.hook = ({ signal }) => new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  clock += 30_000;
  const started = Date.now();
  await f.host.refresh();
  const waited = Date.now() - started;
  assert.ok(waited >= 30 && waited < 2000, `bounded by the limit (waited ${waited} ms)`);
  assert.equal(f.warnings.length, 1);
  world.hook = undefined;
  assert.deepEqual((await f.host.get({})).groups[0].entries.map(item => item.id), before, 'the last state is still what the dialog shows');
});
