import test from 'node:test';
import assert from 'node:assert/strict';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import * as RoleCompaction from '../../compaction.js';
import { fixture, LEGACY, MODEL, HEAD, execute, prompt, settle, delay } from './policy-fixture.mjs';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry';
import { pathToFileURL } from 'node:url';
import { buildForkSeed } from '@deepseek-ai/dsh-session';
import { bindScopeParent, scopeOf } from '@deepseek-ai/dsh-scope';

const LEGACY_COMPACT = { auto: true, summarizationProvider: 'baseline', summarizationModel: MODEL,
  maxTokens: 16384, headroomTokens: 65536, thresholdRatio: 0.6, retainRatio: 0.15 };
const pair = (orchestrator, implementer = null) => ({ pair: { orchestrator, implementer }, revision: 1 });
const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep this fixture fact.' }] }], tools: [] };

class CompactModel extends LlmAdapter {
  constructor() { super(); this.requests = []; }
  async resolveModel(provider, model) {
    return { provider, id: model, name: provider, inputModalities: ['text'],
      context: { contextWindow: provider.startsWith('coder') ? 8192 : 1048576 }, defaultMaxTokens: provider.startsWith('coder') ? 2048 : 32768 };
  }
  async *stream(options) {
    this.requests.push(options);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'Fixture summary.' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Fixture summary.' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function setup(options = {}) {
  const f = await fixture(options);
  const adapter = new CompactModel();
  f.ctx.llm.registerAdapter([HEAD + '-compact', 'ninfer-compact', 'coder-compact', 'baseline-compact'], adapter);
  f.roles.compactRouteFor = key => ({ ...f.roles.routeFor(key), provider: f.roles.routeFor(key).provider + '-compact' });
  f.roles.compactRouteForRoute = (provider, model) => [HEAD, 'ninfer', 'coder'].includes(provider)
    ? { provider: provider + '-compact', model } : undefined;
  const group = f.preset.ctx.isolate('compaction').isolate('tokenMeter');
  await group.plugin(TokenMeter);
  const fiber = await group.plugin(RoleCompaction, { legacyCompaction: LEGACY_COMPACT });
  await fiber.await();
  return { ...f, compactionGroup: group, compactionFiber: fiber, compaction: group.get('compaction'), compactModel: adapter };
}

test('one original service realm dispatches two roots to isolated native engines and budgets', async () => {
  const f = await setup({ records: new Map([['long', pair('swift')], ['short', pair('coder')]]) });
  try {
    const long = await f.agent('long'), short = await f.agent('short');
    const a = await f.compaction.engineFor(long), b = await f.compaction.engineFor(short);
    assert.notEqual(a.instanceId, b.instanceId);
    assert.equal(f.compactionGroup.get('compaction').instanceId, f.compaction.instanceId);
    assert.equal(a.config.summarizationProvider, HEAD + '-compact');
    assert.equal(b.config.summarizationProvider, 'coder-compact');
    assert.equal(a.config.headroomTokens, 65536); assert.equal(b.config.headroomTokens, 1024);
    assert.equal(b.config.maxTokens, 1024);
    await Promise.all([a.summarize(input, long), b.summarize(input, short)]);
    assert.deepEqual(f.compactModel.requests.map(request => [request.provider, request.maxTokens]).sort(), [[HEAD + '-compact', 16384], ['coder-compact', 1024]].sort());
    assert.equal(await f.compaction.compactNow(long, new AbortController().signal), null);
  } finally { await f.dispose(); }
});

test('unmanaged compaction keeps the legacy native configuration unchanged', async () => {
  const f = await setup();
  try {
    const agent = await f.agent('legacy-compact');
    const native = await f.compaction.engineFor(agent);
    assert.equal(native.config.summarizationProvider, 'baseline');
    assert.equal(native.config.headroomTokens, 65536); assert.equal(native.config.maxTokens, 16384);
    assert.deepEqual(native.config.modelPolicies, []);
  } finally { await f.dispose(); }
});

test('native automatic hooks stay scoped to the exact agent and recompose safe idle selection changes', async () => {
  const f = await setup({ records: new Map([['first', pair('swift')], ['second', pair('coder')]]) });
  try {
    const first = await f.agent('first'), second = await f.agent('second');
    const a = await f.compaction.engineFor(first), b = await f.compaction.engineFor(second);
    const seen = [];
    const pressureA = a.compactIfNeeded.bind(a), pressureB = b.compactIfNeeded.bind(b);
    a.compactIfNeeded = (...args) => { seen.push(['a', args[0].id]); return pressureA(...args); };
    b.compactIfNeeded = (...args) => { seen.push(['b', args[0].id]); return pressureB(...args); };
    await prompt(f.ctx, first);
    assert.ok(seen.length); assert.ok(seen.every(item => item[0] === 'a' && item[1] === first.id));
    await f.choose(first, { orchestrator: 'coder', implementer: null });
    const changed = await f.compaction.engineFor(first);
    assert.notEqual(changed, a); assert.equal(changed.config.summarizationProvider, 'coder-compact');
    assert.equal(await f.compaction.engineFor(second), b);
  } finally { await f.dispose(); }
});

test('managed children and cold continuations compact through their captured route after parent changes', async () => {
  const f = await setup({ records: new Map([['parent', pair('swift', 'ninfer')]]), workerDelay: 30 });
  try {
    const parent = await f.agent('parent');
    const activation = await execute(f.ctx, parent); assert.equal(activation.isError, false);
    const child = f.ctx.agents.get(await f.ctx.subagents.resolveName(parent, activation.value.name, AbortSignal.timeout(1000))); assert.ok(child);
    const native = await f.compaction.engineFor(child); assert.equal(native.config.summarizationProvider, 'ninfer-compact');
    await settle(f.ctx, parent); await f.choose(parent, { orchestrator: 'coder', implementer: 'coder' });
    const follow = await execute(f.ctx, parent, 'send_message', { agent: activation.value.name, message: 'Continue.' }); assert.equal(follow.isError, false);
    const resumed = f.ctx.agents.get(await f.ctx.subagents.resolveName(parent, activation.value.name, AbortSignal.timeout(1000)));
    assert.equal((await f.compaction.engineFor(resumed)).config.summarizationProvider, 'ninfer-compact');
    await settle(f.ctx, parent);
  } finally { await f.dispose(); }
});

test('disposing compaction withdraws original service and every private native engine', async () => {
  const f = await setup({ records: new Map([['dispose', pair('swift')]]) });
  try {
    const agent = await f.agent('dispose'); await f.compaction.engineFor(agent);
    await f.compactionFiber.dispose();
    assert.equal(f.compactionGroup.get('compaction'), undefined);
    await assert.rejects(() => f.compaction.engineFor(agent), /disposed/i);
    await prompt(f.ctx, agent); assert.ok(f.adapter.requests.length);
  } finally { await f.dispose(); }
});

test('manual dispatcher reserves native maintenance before asynchronous engine refresh and defers waking prompts', async () => {
  const f = await setup({ records: new Map([['manual', pair('swift')]]) });
  let release, pending;
  let settled = false;
  const held = new Promise(resolve => { release = resolve; });
  try {
    const agent = await f.agent('manual');
    let entered = false;
    const nativeLookup = f.compaction.engineFor.bind(f.compaction);
    f.compaction.engineFor = async owner => { entered = true; await held; return nativeLookup(owner); };
    pending = f.compaction.compactNow(agent, new AbortController().signal);
    pending.then(() => { settled = true; }, () => { settled = true; });
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Queued behind maintenance.' }], source: { kind: 'user' } }));
    await delay(5);
    assert.equal(entered, true); assert.equal(settled, false);
    assert.equal(agent.status, 'idle'); assert.equal(f.adapter.requests.length, 0);
    release(); await pending; await settle(f.ctx, agent);
    assert.ok(f.adapter.requests.length);
  } finally { release(); await pending?.catch(() => {}); await f.dispose(); }
});

test('native preset serviceFor finds the original-realm dispatcher and child composition inherits it without service leaks', async () => {
  const f = await fixture({ mount: false, presets: false, defaults: { orchestrator: 'swift', implementer: 'ninfer' } });
  try {
    f.ctx.llm.registerAdapter([HEAD + '-compact', 'ninfer-compact'], new CompactModel());
    f.roles.compactRouteFor = key => ({ ...f.roles.routeFor(key), provider: f.roles.routeFor(key).provider + '-compact' });
    f.roles.compactRouteForRoute = (provider, model) => [HEAD, 'ninfer', 'coder'].includes(provider)
      ? { provider: provider + '-compact', model } : undefined;
    await f.ctx.plugin(Loader, { baseUrl: pathToFileURL(f.root + '/').href });
    await f.ctx.plugin(AgentPresets, { default: 'native-role' });
    await f.ctx.agentPresets.register({ id: 'native-role', name: 'Native fixture', plugins: [
      { id: 'compaction', name: import.meta.resolve('@deepseek-ai/cordis-plugin-group'), group: true, isolate: { tokenMeter: true, compaction: true }, config: [
        { id: 'token-meter', name: import.meta.resolve('@deepseek-ai/dsh-token-meter') },
        { id: 'role-compaction', name: new URL('../../compaction.js', import.meta.url).href, config: { legacyCompaction: LEGACY_COMPACT } },
      ] },
      { id: 'role-policy', name: new URL('../../policy.js', import.meta.url).href, config: { legacyDelegation: LEGACY } },
    ] });
    const handle = await f.ctx.agents.create({ sessionId: 'native-preset', meta: { cwd: f.root, agentPreset: 'native-role' },
      agentOptions: { provider: HEAD, model: MODEL }, async setup(agentCtx) { await f.ctx.agentPresets.mount(agentCtx, 'native-role'); } });
    f.handles.push(handle);
    // The native compactor's creation listener runs before the policy captures
    // new-session defaults. Its first automatic step must refresh that legacy
    // engine without losing its native hook or using the wrong summary route.
    await prompt(f.ctx, handle.agent, 'Preserve this fixture fact and its context. '.repeat(500));
    assert.equal(handle.agent.session.requestHeader().config.provider, HEAD);
    const dispatcher = f.ctx.agentPresets.serviceFor(handle.agent, 'compaction');
    assert.ok(dispatcher); assert.equal((await dispatcher.engineFor(handle.agent)).config.summarizationProvider, HEAD + '-compact');
    const compacted = await dispatcher.compactNow(handle.agent, new AbortController().signal);
    assert.ok(compacted?.shadowedSeqs.length);
    const marks = [...handle.agent.session.ownEvents()].filter(event => event.type === 'compaction/start' || event.type === 'compaction/end');
    assert.deepEqual(marks.map(event => event.type), ['compaction/start', 'compaction/end']);
    const child = await f.ctx.subagents.startActivation({ provider: 'spawn', label: 'Native scoped child', delivery: 'parent',
      parent: handle.agent, prompt: [{ type: 'text', text: 'Return DONE.' }], maxDepth: 1, agentOptions: { provider: 'ninfer', model: MODEL }, signal: new AbortController().signal });
    const agent = f.ctx.agents.get(child.childId); assert.ok(agent);
    assert.equal(f.ctx.agentPresets.serviceFor(agent, 'compaction').instanceId, dispatcher.instanceId);
    await f.ctx.subagents.waitForTreeWork(handle.agent); await settle(f.ctx, handle.agent);
    assert.deepEqual(f.ctx.agentPresets.inspectCompositions(handle.agent.ctx)[0].leakedServices, []);
  } finally { await f.dispose(); }
});

test('seeded children before their own first request compact on captured smaller worker options rather than inherited head headers', async () => {
  const f = await setup({ records: new Map([['seed-head', pair('swift')]]) });
  try {
    const parent = await f.agent('seed-head'); await prompt(f.ctx, parent);
    const seed = buildForkSeed([...parent.session.ownEvents()], parent.session.seq - 1);
    const handle = await f.ctx.agents.create({ sessionId: 'seed-worker', seed, inheritedEventCount: parent.session.seq,
      meta: { cwd: f.root, origin: 'subagent', parentSession: parent.id, delegationDepth: 1, isSeeded: true },
      agentOptions: { provider: 'coder', model: MODEL, subagentDepth: 1 },
      setup(agentCtx) { bindScopeParent(scopeOf(agentCtx), scopeOf(f.preset.ctx)); } });
    f.handles.push(handle);
    assert.ok(handle.agent.session.firstLiveSeq > 0);
    assert.equal(handle.agent.session.requestHeader().config.provider, HEAD);
    const engine = await f.compaction.engineFor(handle.agent);
    assert.equal(engine.config.summarizationProvider, 'coder-compact');
    assert.equal(engine.config.headroomTokens, 1024);
    assert.equal(f.compactModel.requests.length, 0);
  } finally { await f.dispose(); }
});

test('cold restored children retain their latest own request route even when captured creation options differ', async () => {
  const f = await setup({ records: new Map([['resume-head', pair('swift')]]) });
  try {
    const parent = await f.agent('resume-head');
    const handle = await f.ctx.agents.create({ sessionId: 'resume-worker',
      meta: { cwd: f.root, origin: 'subagent', parentSession: parent.id, delegationDepth: 1 },
      agentOptions: { provider: 'ninfer', model: MODEL, subagentDepth: 1 },
      setup(agentCtx) { bindScopeParent(scopeOf(agentCtx), scopeOf(f.preset.ctx)); } });
    f.handles.push(handle);
    handle.agent.model.select({ provider: 'coder', model: MODEL });
    await prompt(f.ctx, handle.agent);
    assert.equal(handle.agent.session.requestHeader().config.provider, 'coder');
    await f.ctx.sessions.flush(handle.agent.session); await handle.dispose();
    const resumed = await f.ctx.agents.resume({ resumeSessionId: 'resume-worker',
      agentOptions: { provider: 'ninfer', model: MODEL, subagentDepth: 1 },
      setup(agentCtx) { bindScopeParent(scopeOf(agentCtx), scopeOf(f.preset.ctx)); } });
    f.handles.push(resumed);
    assert.ok(resumed.agent.session.firstLiveSeq > resumed.agent.session.inheritedEventCount);
    const engine = await f.compaction.engineFor(resumed.agent);
    assert.equal(engine.config.summarizationProvider, 'coder-compact');
    assert.equal(engine.config.headroomTokens, 1024);
  } finally { await f.dispose(); }
});
