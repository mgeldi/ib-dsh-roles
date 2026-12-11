// The policy and the host together on a real agent loop (D22): the sources are read again when a turn starts (when the last
// read is 3 s old), a role that was re-pointed in Inference Brain takes effect on the next turn, and an Implementer on a declared endpoint
// delegates to that endpoint's route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { LlmError } from '../../dsh/sdk.js';
import { RoleSelectionStore, roleSelectionDomainSpec } from '../../selection-store.js';
import { createRoleHost } from '../../host.js';
import { createSourceRegistry } from '../../sources/registry.js';
import { ownerOf } from '../../selection-id.js';
import { fixture, prompt, twoChildren, MODEL } from './policy-fixture.mjs';

const generic = { provider: 'hermesbrain', model: MODEL };
const provider = id => 'hermesbrain-role-' + createHash('sha256').update(id).digest('hex');

/**
 * Two fake sources in front of the real host: `ib` knows roles (name to model key) and the window of each key, and
 * applies what it knows only when it is read, like the real source; `cloud` declares endpoints. `log` records, in
 * order, what the loop and the host did, so a test can say which step saw which window.
 */
function sources(log) {
  const world = { roles: { planner: 'small' }, windows: { small: 8192, big: 262144, helper: 65536 }, endpoints: {}, applied: undefined, reads: 0 };
  const ib = { id: 'ib', owns: id => ownerOf(id) === 'ib',
    async snapshot() {
      world.reads++; log.push('read');
      world.applied = { ...world.roles };
      return { status: 'ok', groups: [{ id: 'ib-roles', tier: 'candidates', order: 10, entries: Object.entries(world.applied).map(([name, key]) =>
        ({ id: `role:${name}`, kind: 'role', label: name, targetKey: key, slots: ['orchestrator', 'implementer'], selectable: true })) }] };
    },
    routeFor(id) {
      if (!id.startsWith('role:') || world.applied?.[id.slice(5)] === undefined) throw new LlmError('absent', 'HERMES_CATALOG_KEY');
      return Object.freeze({ provider: provider(id), model: MODEL });
    },
    compactRouteFor: id => Object.freeze({ provider: provider(id) + '-compact', model: MODEL }),
    compactRouteForRoute: () => undefined, dispose() {} };
  const cloud = { id: 'cloud', owns: id => ownerOf(id) === 'cloud',
    async snapshot() { return { status: 'ok', groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: Object.entries(world.endpoints).map(([name, slots]) =>
      ({ id: `cloud:${name}`, kind: 'endpoint', label: name, slots, selectable: true })) }] }; },
    routeFor(id) {
      if (world.endpoints[id.slice(6)] === undefined) throw new LlmError('absent', 'HERMES_CATALOG_KEY');
      return Object.freeze({ provider: provider(id), model: MODEL });
    },
    compactRouteFor: id => Object.freeze({ provider: provider(id) + '-compact', model: MODEL }),
    compactRouteForRoute: () => undefined, dispose() {} };
  const registry = createSourceRegistry(); registry.add(ib); registry.add(cloud);
  return { world, registry, windowOf: providerId => {
    const name = Object.keys(world.applied ?? {}).find(role => provider(`role:${role}`) === providerId);
    return name === undefined ? 262144 : world.windows[world.applied[name]];
  } };
}

/** What the loop asks a route for: the window of the key the role pointed to at the last read. */
class RouteModel extends LlmAdapter {
  constructor(inner, windowOf, log) { super(); this.inner = inner; this.windowOf = windowOf; this.log = log; }
  async resolveModel(providerId, model) {
    const contextWindow = this.windowOf(providerId);
    this.log.push(`resolve:${contextWindow}`);
    return { provider: providerId, id: model, name: providerId, context: { contextWindow }, defaultMaxTokens: Math.min(32768, Math.floor(contextWindow / 4)) };
  }
  stream(options) { this.log.push(`request:${options.maxTokens}`); return this.inner.stream(options); }
}

async function setup({ endpoints = {}, defaults = { orchestrator: 'role:planner', implementer: null }, parentProgram } = {}) {
  const log = [], clock = { now: 1_000_000 };
  const s = sources(log); Object.assign(s.world.endpoints, endpoints);
  const store = new RoleSelectionStore({ global: (() => { let value = structuredClone(roleSelectionDomainSpec.global.initial);
    return { get: () => value, set: async next => { value = structuredClone(next); } }; })() });
  await store.choose(undefined, defaults);
  let host;
  const f = await fixture({ pin: false, ...(parentProgram ? { parentProgram } : {}), makeRoles: async ctx => {
    // The host reads the public initial default of a fresh root: the generic Hermes entry, which puts the root in role mode.
    const hostCtx = ctx.isolate('agentDefaultModel'); hostCtx.provide('agentDefaultModel', { currentSelection: () => generic });
    host = await createRoleHost(hostCtx, { sources: s.registry, store, now: () => clock.now });
    return host;
  } });
  await host.get({});   // the first read, as the plugin's start makes it
  const routes = [provider('role:planner'), provider('role:coder')].concat(Object.keys(endpoints).map(name => provider(`cloud:${name}`)));
  f.ctx.llm.registerAdapter(routes, new RouteModel(f.adapter, s.windowOf, log));
  // The generic Hermes entry has an adapter, as it has in the profile: a step that dsh fixed on it before the chosen route
  // was installed is answered by it unless the policy refuses the step.
  f.ctx.llm.registerAdapter(['hermesbrain'], f.adapter);
  log.length = 0;
  return { f, host, store, clock, log, ...s };
}

/** Two turns of one conversation; the role `planner` is re-pointed from `from` to `to` after the first, `after` ms before the second. */
async function repoint(t, { from, to, after = 10_000 }) {
  const x = await setup(); t.after(() => x.f.dispose());
  x.world.roles.planner = from; await x.host.get({});   // the daemon already says `from` when the conversation starts
  const agent = await x.f.agent('turn', { provider: 'hermesbrain', model: MODEL });
  await prompt(x.f.ctx, agent, 'First turn.');
  const first = x.f.adapter.requests.at(-1).maxTokens;
  x.world.roles.planner = to;
  x.clock.now += after; x.log.length = 0; const reads = x.world.reads;
  await prompt(x.f.ctx, agent, 'Second turn.');
  return { x, agent, first, second: { reads: x.world.reads - reads, maxTokens: x.f.adapter.requests.at(-1).maxTokens, log: [...x.log] } };
}

test('a role re-pointed to a smaller model: the very next turn reads the sources first, and its own step already runs on the smaller window', async t => {
  const { x, agent, first, second } = await repoint(t, { from: 'big', to: 'small' });
  assert.equal(first, 32768, 'the window of "big" (262144) allows 32768 tokens of output');
  assert.equal(second.reads, 1, 'the turn 10 s later reads the sources once; a role re-pointed meanwhile is not kept for 30 s');
  assert.equal(agent.session.requestHeader().config.provider, provider('role:planner'), 'the role keeps its provider; only the model behind it changed');
  assert.equal(second.log.indexOf('read'), 0, 'the read is the first thing the turn does with the route');
  assert.deepEqual(second.log.filter(entry => entry.startsWith('resolve:')).map(entry => entry.slice(8)).filter(window => window !== '8192'), [],
    'every fact the loop asked the route for after that is the new window: the step that triggers the refresh already sees it');
  assert.equal(second.maxTokens, 2048, 'and the output limit follows the smaller window in the same step');
  assert.equal(x.f.adapter.requests.length, 2, 'one request per turn');
});

test('a turn within 3 s of the last read shares that read and the turn after the 3 s sees the change', async t => {
  const { x, agent, second } = await repoint(t, { from: 'big', to: 'small', after: 1_000 });
  assert.equal(second.reads, 0, 'the read of the first turn is 1 s old');
  assert.equal(second.maxTokens, 32768, 'so a role re-pointed in that second is not seen yet');
  x.clock.now += 2_000; x.log.length = 0;
  await prompt(x.f.ctx, agent, 'Third turn, 3 s after the read.');
  assert.equal(x.log[0], 'read', 'the next turn reads');
  assert.equal(x.f.adapter.requests.at(-1).maxTokens, 2048);
});

test('a role re-pointed to a bigger model: the facts are the new window at once, the output limit of a running series stays at the lower value', async t => {
  const { first, second } = await repoint(t, { from: 'small', to: 'big' });
  assert.equal(first, 2048);
  assert.equal(second.log[0], 'read');
  assert.ok(second.log.filter(entry => entry.startsWith('resolve:')).every(entry => entry === 'resolve:262144'), 'the window the loop sees is the new one');
  assert.equal(second.maxTokens, 2048, 'the request header of the series keeps its output limit; the policy only ever lowers it (the README says so)');
});

test('a role created in Inference Brain after the last read: the turn that reads it is refused with the reason and never answered on the generic model, the next turn runs on the role', async t => {
  const x = await setup({ defaults: { orchestrator: 'role:coder', implementer: null } }); t.after(() => x.f.dispose());
  const agent = await x.f.agent('late-role', { provider: 'hermesbrain', model: MODEL });
  const events = () => [...agent.session.ownEvents()].map(item => JSON.stringify(item)).join('\n');
  await prompt(x.f.ctx, agent, 'The role does not exist yet.');
  assert.equal(x.f.adapter.requests.length, 0, 'refused: nothing is substituted and nothing is sent');
  assert.match(events(), /HERMES_CATALOG_KEY/);
  x.world.roles.coder = 'helper';
  x.clock.now += 30_000;
  await prompt(x.f.ctx, agent, 'Now it does exist.');
  // dsh fixes the model of a step before the prompt is assembled, so the step that reads the new role still holds the
  // generic Hermes entry, which has an adapter. The read has been made by then and the policy has selected the role's
  // route for the next step, but this step must not go out on the generic model: it is refused, and says so.
  assert.equal(x.f.adapter.requests.length, 0, 'the generic Hermes model answered nothing');
  assert.match(events(), /nächste Nachricht nutzt die Auswahl/, 'the refusal says the choice was not ready and the next message uses it');
  assert.equal(agent.model.current().provider, provider('role:coder'));
  await prompt(x.f.ctx, agent, 'And once more.');
  // Alpha parks inputs rejected before the request and drains all three once
  // the selected route is ready. No queued turn can use the generic provider.
  assert.equal(x.f.adapter.requests.length, 3);
  for (const request of x.f.adapter.requests) {
    assert.equal(request.provider, provider('role:coder'));
    assert.equal(request.maxTokens, 16384, 'the window of "helper" (65536)');
  }
});

test('the policy calls the refresh of the service, and a refresh that fails does not stop the turn', async t => {
  const x = await setup({ parentProgram: twoChildren }); t.after(() => x.f.dispose());
  const agent = await x.f.agent('steps', { provider: 'hermesbrain', model: MODEL });
  let calls = 0; const original = x.host.refresh;
  x.f.roles.refresh = async () => { calls++; await original(); };
  await prompt(x.f.ctx, agent, 'Work.');
  assert.ok(calls >= 1, 'the policy called the service');
  const requestsBefore = x.f.adapter.requests.length;
  x.f.roles.refresh = async () => { throw new Error('the refresh itself failed'); };
  await prompt(x.f.ctx, agent, 'Again.');
  assert.ok(x.f.adapter.requests.length > requestsBefore, 'the turn went on with the last state');
  assert.equal(agent.session.requestHeader().config.provider, provider('role:planner'));
});

test('a source that never answers delays the turn by the time limit at most, then the last routes are used', async t => {
  const x = await setup(); t.after(() => x.f.dispose());
  const agent = await x.f.agent('hang', { provider: 'hermesbrain', model: MODEL });
  const original = x.registry.snapshot.bind(x.registry);
  x.registry.snapshot = options => (options?.signal ? new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })) : original(options));
  x.clock.now += 60_000;
  const started = Date.now();
  await prompt(x.f.ctx, agent, 'The daemon hangs.');
  const waited = Date.now() - started;
  assert.ok(waited >= 4_900 && waited < 9_000, `the wait is the 5 s limit (waited ${waited} ms)`);
  assert.equal(agent.session.requestHeader().config.provider, provider('role:planner'));
  assert.equal(x.f.adapter.requests.at(-1).maxTokens, 2048, 'the facts of the last read');
});

test('an Implementer on a declared endpoint whose slots allow it is what the Orchestrator delegates to', async t => {
  const x = await setup({ endpoints: { 'lab-coder': ['orchestrator', 'implementer'] }, parentProgram: twoChildren,
    defaults: { orchestrator: 'role:planner', implementer: 'cloud:lab-coder' } });
  t.after(() => x.f.dispose());
  // The native fixture's own routing serves the children: the endpoint's provider is a worker route there.
  const endpointRoute = x.host.routeFor('cloud:lab-coder');
  assert.equal(endpointRoute.provider, provider('cloud:lab-coder'));
  const agent = await x.f.agent('delegating', { provider: 'hermesbrain', model: MODEL });
  assert.ok(x.f.ctx.tools.get('subagent', agent), 'delegation is on: the pair has an Implementer');
  await prompt(x.f.ctx, agent, 'Delegate two tasks.');
  const children = x.f.adapter.requests.filter(request => request.provider === endpointRoute.provider);
  assert.equal(children.length, 2, 'both children ran on the declared endpoint\'s route');
  assert.ok(children.every(request => request.model === MODEL));
  assert.equal(x.f.adapter.requests.filter(request => request.provider === provider('role:planner')).length >= 1, true, 'the Orchestrator ran on its role');
  assert.deepEqual(x.f.mounted, ['hermes-roles-implementer', 'hermes-roles-implementer']);
});

test('an endpoint that does not list the Implementer slot is not delegated to: the pair is refused when it is saved, and a saved one disables the child', async t => {
  const x = await setup({ endpoints: { opus: ['orchestrator'] }, defaults: { orchestrator: 'role:planner', implementer: null } });
  t.after(() => x.f.dispose());
  const agent = await x.f.agent('no-slot', { provider: 'hermesbrain', model: MODEL });
  await assert.rejects(x.host.set({ sessionId: agent.id, pair: { orchestrator: 'role:planner', implementer: 'cloud:opus' } }), error => error.code === 'slot-not-allowed');
  assert.equal(x.f.ctx.tools.get('subagent', agent), undefined, 'a combined pair has no delegation');
});
