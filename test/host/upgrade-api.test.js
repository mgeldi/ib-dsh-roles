import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { AgentModel, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent';
import { createScope } from '@deepseek-ai/dsh-scope';
import * as RolePolicy from '../../policy.js';
import * as PresetPolicy from '../strata-models/policy.js';
import * as RoleCompaction from '../../compaction.js';
import { createRoleHost } from '../../host.js';

async function scopedFixture() {
  const root = new Context(), scope = createScope(root, {}), listeners = new Map();
  const ctx = { ...scope.ctx,
    on(name, callback) { const rows = listeners.get(name) ?? []; rows.push(callback); listeners.set(name, rows); return () => {}; },
    effect() {}, get() {}, logger: { warn() {} },
    tools: { getAll: () => [], restrict: () => () => {}, guard: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
    subagents: { waitForTreeWork: async () => {} },
    llm: { resolveModelInfo: async () => ({ defaultMaxTokens: 1024, context: { contextWindow: 8192 } }) },
  };
  let state = modelSelectionProjectionDefinition.init(), seq = 0;
  const session = { header: {}, append(type, data) { state = modelSelectionProjectionDefinition.apply(state, { type, data, seq: seq++ }); } };
  const agent = { id: 'upgrade-fixture', ctx, session, options: { provider: 'legacy', model: 'old', reasoningEffort: 'high' }, status: 'idle' };
  agent.model = new AgentModel(() => state, session, agent.options);
  ctx.agents = { list: () => [agent] };
  const record = { pair: { orchestrator: 'selected', implementer: null }, revision: 1 };
  ctx.hermesRoles = { ensureForAgent: async () => {}, recordFor: () => record, isRoleModeFor: () => true,
    nativeSelectionFor: () => agent.model.current(), routeFor: () => ({ provider: 'selected', model: 'new' }) };
  return { ctx, agent, listeners, async dispose() { await scope.dispose(); await root.fiber.dispose(); } };
}

test('role policy selects through native AgentModel before step preparation and preserves frozen requests', async () => {
  const f = await scopedFixture();
  try {
    await RolePolicy.apply(f.ctx, { legacyDelegation: null, delegationTools: [] });
    assert.deepEqual(f.agent.model.current(), { provider: 'selected', model: 'new' });
    const frozen = { provider: 'frozen', model: 'already-prepared', reasoningEffort: 'low', maxTokens: 500 };
    let result = frozen;
    for (const hook of f.listeners.get('agent/request') ?? []) result = await hook({}, async () => result);
    assert.deepEqual(result, frozen);
  } finally { await f.dispose(); }
});

test('preset policy records native selection while preserving explicit child authority', async () => {
  const f = await scopedFixture();
  try {
    PresetPolicy.apply(f.ctx, { provider: 'preset', model: 'pinned', reasoningEffort: 'medium' });
    assert.deepEqual(f.agent.model.current(), { provider: 'preset', model: 'pinned', reasoningEffort: 'medium' });
    assert.equal(f.listeners.get('agent/request')?.length ?? 0, 0);
  } finally { await f.dispose(); }
});

test('a recovered saved route is selected synchronously before a waking step captures its model', async () => {
  const f = await scopedFixture();
  try {
    f.ctx.hermesRoles.routeFor = () => { throw new Error('temporarily unavailable'); };
    await RolePolicy.apply(f.ctx, { legacyDelegation: null, delegationTools: [] });
    assert.equal(f.agent.model.current().provider, 'legacy');
    f.ctx.hermesRoles.routeFor = () => ({ provider: 'recovered', model: 'ready' });
    for (const hook of f.listeners.get('agent/status') ?? []) hook({ agent: f.agent, status: 'running' });
    assert.deepEqual(f.agent.model.current(), { provider: 'recovered', model: 'ready' });
  } finally { await f.dispose(); }
});

test('role host awaits projection acquisition before exposing a consumer', async () => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const ctx = { agents: { get() {}, list: () => [] }, sessionProjections: { register: () => ready }, on() {}, effect() {} };
  let published = false;
  const creating = Promise.resolve(createRoleHost(ctx, { sources: { snapshot() {}, routeFor() {} }, store: { choose() {} } })).then(value => { published = true; return value; });
  await Promise.resolve();
  assert.equal(published, false);
  release({ stateOf: () => ({ pending: { provider: 'native', model: 'selected' } }) });
  const host = await creating;
  assert.deepEqual(host.nativeSelectionFor({ session: {} }), { provider: 'native', model: 'selected' });
});

test('compaction rejects failed projection acquisition before installing consumers', async () => {
  const f = await scopedFixture();
  try {
    f.ctx.sessionProjections = { register: async () => { throw new Error('projection unavailable'); } };
    await assert.rejects(RoleCompaction.apply(f.ctx, {}), /projection unavailable/);
    assert.equal(f.listeners.size, 0);
  } finally { await f.dispose(); }
});
