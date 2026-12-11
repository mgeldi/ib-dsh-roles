import test from 'node:test';
import assert from 'node:assert/strict';
import { bindScopeParent, scopeOf } from '@deepseek-ai/dsh-scope';
import { installRoleInitialization } from '../../index.js';
import { fixture, MODEL } from '../strata-models/native-fixture.mjs';

test('global index initialization awaits saved records without stopping later native scoped startup and managed-resume listeners', async () => {
  const f = await fixture({ includeSubagent: false, pin: false, parentProgram: () => [] });
  const records = new Map(), calls = [], scoped = [];
  const service = { async ensureForAgent(agent, source) {
    calls.push([agent.id, source]);
    await Promise.resolve();
    if (!records.has(agent.id)) records.set(agent.id, { pair: { orchestrator: 'fixture', implementer: null }, revision: 1 });
    return records.get(agent.id); // The real host returns a nonundefined record.
  } };
  try {
    installRoleInitialization(f.ctx, service);
    f.preset.ctx.on('agent/created', ({ agent, source }) => { scoped.push([agent.id, source]); });
    const agent = await f.agent('index-native-created');
    assert.deepEqual(scoped, [[agent.id, 'startup']]);
    assert.ok(records.has(agent.id));
    await f.ctx.sessions.flush(agent.session);
    await f.handles.pop().dispose();
    const resumed = await f.ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: { provider: 'baseline', model: MODEL },
      setup(agentCtx) { bindScopeParent(scopeOf(agentCtx), scopeOf(f.preset.ctx)); } });
    f.handles.push(resumed);
    assert.deepEqual(scoped, [[agent.id, 'startup'], [agent.id, 'resume']]);
    assert.deepEqual(calls, [[agent.id, 'startup'], [agent.id, 'resume']]);
  } finally { await f.dispose(); }
});
