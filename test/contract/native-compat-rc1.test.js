// Moved from test/legacy. The native model selection of the installed runtime: what policy.js and host.js call
// (`agent.model.select`, `agent.model.current`) records a durable intent and nothing else. The class is reached the
// way the start-up probe reaches it, because dsh-agent is not linked in the profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentModel as linked } from '@deepseek-ai/dsh-agent';
import { loadAgentModel, probeRuntime } from '../../dsh/probe.js';

test('the probe reaches the very AgentModel the runtime ships', async () => {
  const AgentModel = await loadAgentModel();
  assert.equal(AgentModel, linked, 'one class instance: what the probe checks is what dsh runs');
  assert.equal(typeof AgentModel.prototype.select, 'function');
  assert.equal(typeof AgentModel.prototype.current, 'function');
  assert.deepEqual((await probeRuntime()).failures.filter(failure => failure.id === 'agent-model'), []);
});

test('native model selection records a durable intent without resuming an agent, resolving an adapter or touching the deployment default', async () => {
  const AgentModel = await loadAgentModel();
  const state = { pending: null, lastUsed: null };
  const events = [];
  const model = new AgentModel(() => state, {
    append(type, selection) {
      events.push({ type, selection });
      state.pending = selection;
    },
  }, { provider: 'fixture-default', model: 'default-model' });
  const selected = { provider: 'hermesbrain-role-' + 'a'.repeat(64), model: 'hermes-brain', reasoningEffort: 'high' };
  assert.deepEqual(model.current(), { provider: 'fixture-default', model: 'default-model' });
  model.select(selected);
  assert.deepEqual(events, [{ type: 'model/selection', selection: selected }]);
  assert.deepEqual(model.current(), selected);
  model.select({ ...selected });
  assert.equal(events.length, 1, 'repeated selection is idempotent');
  const current = model.current();
  current.provider = 'changed-copy';
  assert.equal(model.current().provider, selected.provider, 'current returns owned metadata');
});
