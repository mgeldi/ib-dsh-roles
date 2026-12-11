import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, LEGACY, execute, prompt, settle, HEAD, MODEL, twoChildren, delay, deferred } from './policy-fixture.mjs';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { bindScopeParent, scopeOf } from '@deepseek-ai/dsh-scope';
import { buildForkSeed } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';

const pair = (implementer = null, orchestrator = 'swift') => ({ orchestrator, implementer });
// A native pick of the user: the saved role mode goes off and the agent's own selection is the model. The policy does
// not force it (dsh 0.2.2 selects natively), so the test selects it the way the model picker does.
const pickNative = (f, agent, selection) => {
  f.roles.modes.set(agent.id, false); f.roles.nativeChoices.set(agent.id, selection); agent.model.select(selection);
};
const record = value => ({ pair: value, revision: 1 });

test('combined roots hide and reject actual delegation/control bypasses and retain coding tools', async () => {
  const f = await fixture({ defaults: pair() });
  try {
    const agent = await f.agent('combined');
    const schemas = f.ctx.tools.getAll(agent).map(tool => tool.name);
    for (const name of ['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'workflow', 'ralph', 'send_message', 'interrupt_agent']) {
      assert.equal(schemas.includes(name), false, name);
      const result = await execute(f.ctx, agent, name, name === 'send_message' ? { agent: 'absent', message: 'No.' } : {});
      assert.equal(result.isError, true, name);
    }
    assert.ok(schemas.includes('write') && schemas.includes('edit'));
    await prompt(f.ctx, agent);
    assert.equal(f.adapter.requests[0].provider, HEAD);
  } finally { await f.dispose(); }
});

test('separate role pins native child options before managed activation and retains serial gate', async () => {
  const f = await fixture({ defaults: pair('coder'), parentProgram: twoChildren });
  try {
    const agent = await f.agent('separate');
    assert.ok(f.ctx.tools.get('subagent', agent));
    await prompt(f.ctx, agent);
    const children = f.adapter.requests.filter(request => request.provider === 'coder');
    assert.equal(children.length, 2);
    assert.equal(f.adapter.workerPeak, 1);
    assert.ok(children.every(request => request.model === MODEL));
    assert.ok(children.every(request => request.maxTokens === 32768));
    assert.deepEqual(f.mounted, ['hermes-roles-implementer', 'hermes-roles-implementer'], 'each child runs under the Implementer preset, which owns the persona and the tools');
    assert.deepEqual(f.ctx.agentDefaultModel.currentSelection(), { provider: 'baseline', model: MODEL });
    assert.deepEqual({ ...agent.model.current() }, { provider: HEAD, model: MODEL }, 'the root runs the saved Orchestrator route, selected natively');
  } finally { await f.dispose(); }
});

test('legacy unknown/resumed roots keep native delegation and fixed historical routing', async () => {
  const f = await fixture();
  try {
    const agent = await f.agent('legacy');
    await prompt(f.ctx, agent);
    assert.equal(agent.session.requestHeader().config.provider, HEAD);
    const result = await execute(f.ctx, agent); assert.equal(result.isError, false);
    await settle(f.ctx, agent);
    assert.ok(f.adapter.requests.some(request => request.provider === LEGACY.agentOptions.provider));
    assert.equal(f.roles.recordFor(agent), undefined);
  } finally { await f.dispose(); }
});

test('idle changes dispose local native tool, restore combined coding, and mount the next selected worker', async () => {
  const f = await fixture({ defaults: pair('ninfer') });
  try {
    const agent = await f.agent('toggle');
    assert.ok(f.ctx.tools.get('subagent', agent));
    await f.choose(agent, pair());
    assert.equal(f.ctx.tools.get('subagent', agent), undefined);
    await f.choose(agent, pair('coder'));
    const result = await execute(f.ctx, agent); assert.equal(result.isError, false);
    await settle(f.ctx, agent);
    assert.ok(f.adapter.requests.some(request => request.provider === 'coder'));
  } finally { await f.dispose(); }
});

test('previous children keep their captured worker route when continued after parent selection changes', async () => {
  const f = await fixture({ defaults: pair('ninfer') });
  try {
    const agent = await f.agent('cold-parent');
    const child = await execute(f.ctx, agent); assert.equal(child.isError, false); await settle(f.ctx, agent);
    await f.choose(agent, pair('coder', 'baseline'));
    const followup = await execute(f.ctx, agent, 'send_message', { agent: child.value.name, message: 'Continue.' });
    assert.equal(followup.isError, false); await settle(f.ctx, agent);
    assert.equal(f.adapter.requests.filter(request => request.provider === 'ninfer').length, 2);
    assert.equal(f.adapter.requests.filter(request => request.provider === 'coder').length, 0);
    assert.equal(agent.session.requestHeader().config.provider, 'baseline');
  } finally { await f.dispose(); }
});

test('an existing saved pair wins over newer defaults and controller selection hooks', async () => {
  const f = await fixture({ defaults: pair('coder'), records: new Map([['old', record(pair(null, 'baseline'))]]) });
  try {
    const agent = await f.agent('old');
    installModelSelection(agent.ctx, { current: { provider: HEAD, model: MODEL }, assembled: undefined });
    await prompt(f.ctx, agent);
    assert.equal(agent.session.requestHeader().config.provider, 'baseline');
    assert.equal(f.ctx.tools.get('subagent', agent), undefined);
    const newRoot = await f.agent('new'); await prompt(f.ctx, newRoot);
    assert.equal(newRoot.session.requestHeader().config.provider, HEAD);
    assert.ok(f.ctx.tools.get('subagent', newRoot));
  } finally { await f.dispose(); }
});

test('late mount uses unknown source and never captures new defaults into existing legacy roots', async () => {
  const f = await fixture({ defaults: pair(), mount: false });
  try {
    const agent = await f.agent('late');
    await f.mountPolicy();
    assert.deepEqual(f.roles.ensureCalls, [['late', 'unknown']]);
    assert.equal(f.roles.recordFor(agent), undefined);
    assert.ok(f.ctx.tools.get('subagent', agent));
    await f.roleFiber.dispose();
    assert.equal(f.ctx.tools.get('subagent', agent), undefined);
  } finally { await f.dispose(); }
});

test('model-authored route overrides cannot bypass the selected Implementer and frozen arguments stay untouched', async () => {
  const f = await fixture({ defaults: pair('coder') });
  try {
    const agent = await f.agent('override');
    const args = Object.freeze({ description: 'Attempt override', prompt: 'Return DONE.', provider: 'ninfer', model: MODEL });
    const result = await execute(f.ctx, agent, 'subagent', args);
    assert.equal(result.isError, true);
    assert.equal(args.provider, 'ninfer'); assert.equal(f.adapter.requests.length, 0);
  } finally { await f.dispose(); }
});

test('a saved ordinary seeded fork remains a managed root while actual children never receive defaults', async () => {
  const f = await fixture({ defaults: pair('coder') });
  try {
    const original = await f.agent('seed-source'); await prompt(f.ctx, original);
    const seed = buildForkSeed([...original.session.ownEvents()], original.session.seq - 1);
    f.records.set('seed-root', record(pair(null, 'baseline')));
    const handle = await f.ctx.agents.create({ sessionId: 'seed-root', seed, inheritedEventCount: original.session.seq,
      meta: { cwd: f.root, isSeeded: true, parentSession: original.id }, agentOptions: { provider: 'baseline', model: MODEL },
      setup(agentCtx) { bindScopeParent(scopeOf(agentCtx), scopeOf(f.preset.ctx)); } });
    f.handles.push(handle); await prompt(f.ctx, handle.agent);
    assert.equal(handle.agent.session.requestHeader().config.provider, 'baseline');
    assert.equal(f.ctx.tools.get('subagent', handle.agent), undefined);
    const child = await execute(f.ctx, original); assert.equal(child.isError, false); await settle(f.ctx, original);
    const childId = await f.ctx.subagents.resolveName(original, child.value.name, AbortSignal.timeout(1000));
    assert.equal(f.roles.ensureCalls.some(([id]) => id === childId), false);
    assert.equal(f.records.has(childId), false);
  } finally { await f.dispose(); }
});

test('a running root keeps its prompt/request snapshot and defers changed selection until idle', async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ defaults: pair(), parentProgram: async count => {
    if (count === 1) { entered.resolve(); await release.promise; } return [];
  } });
  try {
    const agent = await f.agent('busy'); const running = prompt(f.ctx, agent); await entered.promise;
    await f.choose(agent, pair(null, 'baseline'));
    assert.equal(f.adapter.requests[0].provider, HEAD);
    release.resolve(); await running; await agent.whenIdle(); await delay(5);
    await prompt(f.ctx, agent); assert.equal(f.adapter.requests.at(-1).provider, 'baseline');
  } finally { release.resolve(); await f.dispose(); }
});

test('late inherited delegation tools are hidden and rejected in combined mode', async () => {
  const f = await fixture({ defaults: pair() });
  try {
    const agent = await f.agent('late-tool');
    f.ctx.tools.register(defineTool({ name: 'subagent_new_backend', description: 'Fixture late capability', parameters: {},
      output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [{ type: 'text', text: 'OK' }] },
      async execute() { throw new Error('Delegation bypass executed'); } }));
    assert.equal(f.ctx.tools.get('subagent_new_backend', agent), undefined);
    assert.equal((await execute(f.ctx, agent, 'subagent_new_backend', {})).isError, true);
  } finally { await f.dispose(); }
});

test('saved missing models remain repairable roots and fail only at request admission without replacing their pair', async () => {
  const missing = pair('missing-worker', 'missing-head');
  const f = await fixture({ records: new Map([['orphan', record(missing)]]) });
  try {
    const agent = await f.agent('orphan');
    assert.deepEqual(f.records.get(agent.id).pair, missing);
    assert.equal(f.ctx.tools.get('subagent', agent), undefined);
    await prompt(f.ctx, agent);
    assert.equal(f.adapter.requests.length, 0);
    await f.choose(agent, pair('coder', 'baseline'));
    await prompt(f.ctx, agent);
    assert.equal(agent.session.requestHeader().config.provider, 'baseline');
  } finally { await f.dispose(); }
});

test('native cloud selection disables role overrides while retaining saved pair and reactivates on generic Hermes choice', async () => {
  const saved = pair();
  const f = await fixture({ defaults: saved, pin: false });
  try {
    const agent = await f.agent('native-mode');
    const selection = { current: { provider: 'baseline', model: MODEL }, assembled: undefined };
    installModelSelection(agent.ctx, selection);
    await prompt(f.ctx, agent); assert.equal(agent.session.requestHeader().config.provider, HEAD);
    pickNative(f, agent, { provider: 'baseline', model: MODEL });
    await f.ctx.parallel('hermes-roles/changed', agent.id);
    await prompt(f.ctx, agent); assert.equal(agent.session.requestHeader().config.provider, 'baseline');
    assert.deepEqual(f.records.get(agent.id).pair, saved);
    assert.ok(f.ctx.tools.get('subagent', agent)); // Native legacy tool comes back outside role mode.
    f.roles.modes.set(agent.id, true);
    await f.ctx.parallel('hermes-roles/changed', agent.id);
    await prompt(f.ctx, agent); assert.equal(agent.session.requestHeader().config.provider, HEAD);
    assert.equal(f.ctx.tools.get('subagent', agent), undefined);
  } finally { await f.dispose(); }
});

test('saved inactive native selection beats old fixed preset pins while unmanaged legacy pins remain intact', async () => {
  const f = await fixture({ defaults: pair(), pin: true });
  try {
    const agent = await f.agent('fixed-native-choice');
    pickNative(f, agent, { provider: 'baseline', model: MODEL });
    await f.ctx.parallel('hermes-roles/changed', agent.id);
    await prompt(f.ctx, agent); assert.equal(agent.session.requestHeader().config.provider, 'baseline');
    f.roles.defaults = undefined;
    const legacy = await f.agent('still-fixed-legacy'); await prompt(f.ctx, legacy);
    assert.equal(legacy.session.requestHeader().config.provider, HEAD);
  } finally { await f.dispose(); }
});

test('presets without a legacy delegate stay tool-free outside role mode and use bounded native fallback only for selected workers', async () => {
  const f = await fixture({ legacyDelegation: null });
  try {
    const legacy = await f.agent('minimal-legacy'); assert.equal(f.ctx.tools.get('subagent', legacy), undefined);
    await f.choose(legacy, pair('coder'));
    const activation = await execute(f.ctx, legacy); assert.equal(activation.isError, false);
    await settle(f.ctx, legacy);
    assert.ok(f.adapter.requests.some(request => request.provider === 'coder'));
    f.roles.modes.set(legacy.id, false); f.roles.nativeChoices.set(legacy.id, { provider: 'baseline', model: MODEL });
    await f.ctx.parallel('hermes-roles/changed', legacy.id);
    assert.equal(f.ctx.tools.get('subagent', legacy), undefined);
  } finally { await f.dispose(); }
});

test('active role roots bound inherited large output controls to the selected small model without changing native cloud controls', async () => {
  const f = await fixture({ defaults: pair(null, 'coder'), pin: false });
  const resolve = f.adapter.resolveModel.bind(f.adapter);
  f.adapter.resolveModel = async (provider, model) => {
    const info = await resolve(provider, model);
    return provider === 'coder' ? { ...info, context: { contextWindow: 8192 }, defaultMaxTokens: 2048 } : info;
  };
  try {
    const agent = await f.agent('small-head', { maxTokens: 100000 });
    await prompt(f.ctx, agent); assert.equal(agent.session.requestHeader().config.maxTokens, 2048);
    f.roles.modes.set(agent.id, false); f.roles.nativeChoices.set(agent.id, { provider: 'baseline', model: MODEL });
    await f.ctx.parallel('hermes-roles/changed', agent.id);
    await prompt(f.ctx, agent); assert.equal(agent.session.requestHeader().config.maxTokens, 2048);
    const legacy = await f.agent('large-native', { maxTokens: 100000 });
    f.roles.modes.set(legacy.id, false); f.roles.nativeChoices.set(legacy.id, { provider: 'baseline', model: MODEL });
    await f.ctx.parallel('hermes-roles/changed', legacy.id);
    await prompt(f.ctx, legacy); assert.equal(legacy.session.requestHeader().config.maxTokens, 100000);
  } finally { await f.dispose(); }
});

test('a saved missing key that becomes available recovers at the next request without editing its pair or revision', async () => {
  const f = await fixture({ records: new Map([['returns', { pair: pair(null, 'missing-head'), revision: 7 }]]) });
  try {
    const agent = await f.agent('returns'); await prompt(f.ctx, agent); assert.equal(f.adapter.requests.length, 0);
    const route = f.roles.routeFor.bind(f.roles);
    f.roles.routeFor = key => key === 'missing-head' ? { provider: 'baseline', model: MODEL } : route(key);
    await prompt(f.ctx, agent); assert.equal(agent.session.requestHeader().config.provider, 'baseline');
    assert.deepEqual(f.records.get(agent.id), { pair: pair(null, 'missing-head'), revision: 7 });
  } finally { await f.dispose(); }
});

test('first request rechecks native role mode even when a pending selection refresh lost its idle boundary', async () => {
  const f = await fixture({ defaults: pair(null, 'baseline'), pin: false });
  try {
    const agent = await f.agent('wake-selection');
    f.roles.modes.set(agent.id, false); f.roles.nativeChoices.set(agent.id, { provider: HEAD, model: MODEL });
    await f.ctx.parallel('hermes-roles/changed', agent.id);
    f.ctx.on('agent/status', ({ agent: owner, status }) => {
      if (owner === agent && status === 'running') f.roles.modes.set(agent.id, true);
    });
    await prompt(f.ctx, agent);
    assert.equal(agent.session.requestHeader().config.provider, 'baseline');
  } finally { await f.dispose(); }
});

test('active local Implementer uses native spawn even when the original preset delegate is an external provider', async () => {
  const f = await fixture({ defaults: pair('coder'), legacyDelegation: { ...LEGACY, provider: 'missing-external-provider' } });
  try {
    const agent = await f.agent('local-worker-from-external');
    const activation = await execute(f.ctx, agent); assert.equal(activation.isError, false);
    await settle(f.ctx, agent); assert.ok(f.adapter.requests.some(request => request.provider === 'coder'));
  } finally { await f.dispose(); }
});

test('the policy routes the Orchestrator and the worker at the saved reasoning levels', async () => {
  const f = await fixture({ defaults: { orchestrator: 'swift', implementer: 'coder', efforts: { orchestrator: 'high', implementer: 'low' } } });
  try {
    // The stand-in answers routes; record what the policy asks for and the route it gets back, echoing the level
    // the way a reasoning source does. Levels here are deliberately unlike the fixture's native defaults.
    const calls = [];
    const original = f.roles.routeFor.bind(f.roles);
    f.roles.routeFor = (key, effort) => {
      const route = effort === undefined ? original(key) : Object.freeze({ ...original(key), reasoningEffort: effort });
      calls.push([key, effort, route]);
      return route;
    };
    const agent = await f.agent('leveled');
    const orchestrator = calls.find(([key]) => key === 'swift');
    const worker = calls.find(([key]) => key === 'coder');
    assert.ok(orchestrator, 'the Orchestrator route is resolved');
    assert.ok(worker, 'the worker route is resolved');
    assert.deepEqual([orchestrator[0], orchestrator[1]], ['swift', 'high'], 'the Orchestrator route is asked for the saved level');
    assert.deepEqual([worker[0], worker[1]], ['coder', 'low'], 'the worker route is asked for the saved level');
    assert.equal(orchestrator[2].reasoningEffort, 'high', 'the Orchestrator route carries the saved level');
    assert.equal(worker[2].reasoningEffort, 'low', 'the worker route carries the saved level');
    assert.deepEqual({ ...agent.model.current() }, { provider: HEAD, model: MODEL, reasoningEffort: 'high' },
      'the root runs the Orchestrator route at the saved level');
    assert.deepEqual([...new Set(calls.map(([key]) => key))].sort(), ['coder', 'swift'], 'only the two main routes are resolved; no compact route is touched');
  } finally { await f.dispose(); }
});

test('a record without a saved level routes exactly as before, with no effort asked for', async () => {
  const f = await fixture({ defaults: pair('coder') });
  try {
    const calls = [];
    const original = f.roles.routeFor.bind(f.roles);
    f.roles.routeFor = (key, effort) => { calls.push([key, effort]); return original(key, effort); };
    const agent = await f.agent('plain');
    assert.ok(calls.length > 0);
    assert.ok(calls.every(([, effort]) => effort === undefined), 'no level is asked for when none is saved');
    assert.deepEqual({ ...agent.model.current() }, { provider: HEAD, model: MODEL }, 'the selected route carries no effort');
  } finally { await f.dispose(); }
});
