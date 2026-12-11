// The start-up probe against a fake context: one shape removed reports exactly that id, all missing shapes in one message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { storageDomainRequire } from '../sdk-anchor.mjs';
import { SHAPES, RUNTIME_SHAPE_IDS, TESTED_VERSIONS, HostProbeError, assertHost, formatFailures, probeHost, probeRuntime } from '../../dsh/probe.js';

const fn = () => {};
const agent = () => ({ model: { select: fn, current: fn }, session: { header: {} }, runMaintenance: fn });
const healthyCtx = (agents = []) => ({
  on: fn, effect: fn, parallel: fn,
  llm: { registerAdapter: fn, resolveModelInfo: fn }, storageDomain: { open: fn },
  sessionPersistence: { stat: fn }, sessionQuery: { readSession: fn },
  sessionProjections: { register: async () => ({ stateOf: fn, readerFor: fn, dispose: async () => {} }) },
  agents: { get: fn, list: () => agents, }, subagents: { rootOf: fn, waitForTreeWork: fn },
  agentDefaultModel: { currentSelection: fn }, tools: { getAll: fn, restrict: fn, guard: fn },
  systemPrompt: { section: fn, getSectionOrder: fn }, credentials: { resolve: fn }, typert: { register: fn },
  hermesRouting: { router: {}, registerModelKeys: fn },
});
const modules = {
  '@deepseek-ai/dsh-storage-domain': { DomainFacility: class { open() {} } },
  '@deepseek-ai/dsh-typert-registry': { default: class { register() {} } },
};
const registry = { register: async () => ({ stateOf: fn, readerFor: fn, dispose: async () => {} }) };
const options = (overrides = {}) => ({ require: storageDomainRequire, versionOf: async () => TESTED_VERSIONS[0],
  load: { agentModel: async () => class { select() {} current() {} }, module: async specifier => modules[specifier],
    projectionRegistry: async () => registry, ...overrides } });
const ids = result => result.failures.map(failure => failure.id);

test('an intact context has no failure and the version is tested', async () => {
  const result = await probeHost(healthyCtx([agent()]), options());
  assert.deepEqual(result, { version: TESTED_VERSIONS[0], tested: true, failures: [] });
});

test('every shape has an id, a sentence and a file, and the ids are unique', () => {
  assert.equal(new Set(SHAPES.map(shape => shape.id)).size, SHAPES.length);
  for (const shape of SHAPES) {
    assert.match(shape.id, /^[A-Za-z.]+(?:-[a-z]+)*$/u, shape.id);
    assert.ok(shape.need.length > 10 && /\.js$/u.test(shape.usedBy), shape.id);
  }
  assert.deepEqual(RUNTIME_SHAPE_IDS, ['agent-model', 'projections.register', 'storage-domain', 'typert', 'yaml-zod']);
});

test('removing one shape of the context reports exactly that id', async () => {
  const removals = new Map();
  for (const { id } of SHAPES) {
    const [service, member] = id.split('.');
    if (['agent-model', 'projections.register', 'storage-domain', 'typert', 'yaml-zod', 'ctx.base', 'hermesRouting', 'agent.fields'].includes(id)) continue;
    removals.set(id, ctx => { delete ctx[service][member]; });
  }
  removals.set('ctx.base', ctx => { delete ctx.parallel; });
  removals.set('hermesRouting', ctx => { ctx.hermesRouting.router = null; });
  assert.equal(removals.size, SHAPES.length - 5 - 1, 'every context shape but the live agent has a removal');
  for (const [id, remove] of removals) {
    const ctx = healthyCtx();
    remove(ctx);
    // The registration is the shape on its own and the one the handle check starts from.
    assert.deepEqual(ids(await probeHost(ctx, options())), id === 'sessionProjections.register' ? ['projections.register', id] : [id], id);
  }
  const broken = healthyCtx([agent()]);
  delete broken.agents.list()[0].model.select;
  assert.deepEqual(ids(await probeHost(broken, options())), ['agent.fields']);
  const noSession = healthyCtx([{ ...agent(), session: undefined }]);
  assert.deepEqual(ids(await probeHost(noSession, options())), ['agent.fields']);
  assert.deepEqual(ids(await probeHost(healthyCtx(), options())), [], 'no live agent: nothing to check');
});

test('a service that is gone, or a getter that throws, is one failure and not a crash', async () => {
  const gone = healthyCtx();
  delete gone.credentials;
  assert.deepEqual(ids(await probeHost(gone, options())), ['credentials.resolve']);
  const throwing = healthyCtx();
  Object.defineProperty(throwing, 'tools', { get() { throw new Error('boom'); } });
  assert.deepEqual(ids(await probeHost(throwing, options())), ['tools.getAll', 'tools.restrict', 'tools.guard']);
  const viaGet = { ...healthyCtx(), get: name => (name === 'agentDefaultModel' ? undefined : healthyCtx()[name]) };
  delete viaGet.agentDefaultModel;
  assert.deepEqual(ids(await probeHost(viaGet, options())), ['agentDefaultModel.currentSelection'], 'ctx.get is asked first');
});

test('the runtime shapes: each one on its own', async () => {
  const cases = {
    'agent-model': { agentModel: async () => class { select() {} } },
    'storage-domain': { module: async specifier => (specifier.endsWith('storage-domain') ? { DomainFacility: class {} } : modules[specifier]) },
    typert: { module: async specifier => (specifier.endsWith('typert-registry') ? { default: class {} } : modules[specifier]) },
  };
  for (const [id, override] of Object.entries(cases))
    assert.deepEqual(ids(await probeRuntime(options(override))), [id], id);
  const noDispose = { register: async () => ({ stateOf: fn, readerFor: fn }) };
  assert.deepEqual(ids(await probeRuntime(options({ projectionRegistry: async () => noDispose }))), ['projections.register'], 'a handle without dispose');
  const noStrict = { 'js-yaml': storageDomainRequire('js-yaml'), zod: { z: {} } };
  assert.deepEqual(ids(await probeRuntime({ ...options(), require: name => noStrict[name] })), ['yaml-zod']);
});

test('the runtime check needs no context', async () => {
  assert.deepEqual(await probeRuntime(options()), { version: TESTED_VERSIONS[0], tested: true, failures: [] });
});

test('a version outside the tested list is reported, never a failure', async () => {
  const result = await probeHost(healthyCtx(), { ...options(), versionOf: async () => '0.2.3' });
  assert.deepEqual(result, { version: '0.2.3', tested: false, failures: [] });
  assert.equal((await probeHost(healthyCtx(), { ...options(), versionOf: async () => { throw new Error('no package'); } })).version, 'unknown');
});

test('assertHost lists every missing shape in one error and does not touch the ready line', async () => {
  const ctx = healthyCtx();
  delete ctx.subagents.rootOf; delete ctx.typert; ctx.hermesRouting = undefined;
  await assert.rejects(assertHost(ctx, options()), error => {
    assert.ok(error instanceof HostProbeError);
    assert.deepEqual(error.failures.map(failure => failure.id), ['subagents.rootOf', 'typert.register', 'hermesRouting']);
    assert.equal(error.version, TESTED_VERSIONS[0]);
    const lines = error.message.split('\n');
    assert.match(lines[0], /^hermes-roles: not started, dsh 0\.2\.3-alpha\.3 lacks 3 shapes the plugin needs:$/u);
    assert.doesNotMatch(error.message, /hermes-roles: ready/u);
    assert.equal(lines.filter(line => line.startsWith('  - ')).length, 3);
    assert.match(lines[1], /^  - subagents\.rootOf: ctx\.subagents\.rootOf is a function \(used by host\.js\)$/u);
    return true;
  });
  assert.equal((await assertHost(healthyCtx(), options())).failures.length, 0);
  assert.match(formatFailures({ version: '9', failures: [{ id: 'a', need: 'b', usedBy: 'c.js' }] }), /lacks a shape the plugin needs/u);
});
