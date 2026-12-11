// Saved pairs may route only inside agent presets that mount the role policy.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoleHost } from '../../host.js';
import { Config } from '../../index.js';
import { identityOf, RoleSelectionStore, roleSelectionDomainSpec } from '../../selection-store.js';

const generic = { provider: 'hermesbrain', model: 'hermes-brain' };
const pair = { orchestrator: 'local-coder', implementer: null };
const presetEvent = agentPreset => ({ type: 'agent-preset/selected', data: { agentPreset } });
const choice = { type: 'model/selection', data: generic };
const header = (id, agentPreset) => ({ id, version: 4, createdAt: 1, isSeeded: false, agentPreset });

async function fixture(compatiblePresets = Config({}).compatiblePresets) {
  const live = new Map(), cold = new Map();
  let state = structuredClone(roleSelectionDomainSpec.global.initial);
  const store = new RoleSelectionStore({ global: { get: () => state, set: value => { state = value; } } });
  const ctx = {
    agents: { get: id => live.get(id), list: () => [...live.values()] },
    agentPresets: { presetForSession: session => session.selectedPreset },
    sessionProjections: { register: async () => ({ stateOf: () => undefined }) },
    sessionPersistence: { stat: async id => ({ header: cold.get(id).session }) },
    sessionQuery: { readSession: async id => cold.get(id) },
  };
  const entry = { id: pair.orchestrator, kind: 'model', label: 'Local Coder', slots: ['orchestrator'], selectable: true };
  const sources = {
    snapshot: async () => ({ sources: [], entries: new Map([[entry.id, entry]]),
      groups: [{ id: 'models', source: 'ib', tier: 'all', entries: [entry] }] }),
    routeFor() {},
  };
  const host = await createRoleHost(ctx, { sources, store, compatiblePresets });
  function agent(id, preset, selectedPreset) {
    const result = { id, options: generic, status: 'idle',
      session: { header: header(id, preset), selectedPreset, firstLiveSeq: 0, inheritedEventCount: 0, seq: 0 },
      runMaintenance: task => task(new AbortController().signal) };
    live.set(id, result);
    return result;
  }
  function record(id, preset, ...events) {
    cold.set(id, { session: header(id, preset), inheritedEventCount: 0, events: [choice, ...events] });
  }
  const save = sessionId => host.set({ sessionId, pair, expectedRevision: 0 });
  return { host, store, agent, record, save };
}

test('Standard and explicitly wired custom presets accept role choices on live sessions', async () => {
  const f = await fixture(['standard', 'fixture-custom']);
  const standard = f.agent('one', 'standard');
  const custom = f.agent('two', 'another', 'fixture-custom');
  assert.deepEqual((await f.save(standard.id)).pair, pair);
  assert.deepEqual((await f.save(custom.id)).pair, pair);
  assert.equal(f.host.isRoleModeFor(custom), true);
});

test('an unsupported live preset cannot save roles or inherit the defaults set by the hero', async () => {
  const f = await fixture();
  const unsupported = f.agent('one', 'standard', 'other');
  await assert.rejects(() => f.save(unsupported.id), { code: 'unsupported-preset' });
  assert.equal(f.store.defaults(), null);
  await f.host.set({ pair });
  await f.host.ensureForAgent(unsupported, 'startup');
  assert.deepEqual(f.store.defaults(), pair);
  assert.equal(f.store.read(identityOf(unsupported.session)), undefined);
  assert.equal(f.host.isRoleModeFor(unsupported), false);
});

test('cold sessions use the latest committed preset selection for role apply', async () => {
  const f = await fixture();
  f.record('blocked', 'standard', presetEvent('other'));
  f.record('allowed', 'other', presetEvent('standard'));
  await assert.rejects(() => f.save('blocked'), { code: 'unsupported-preset' });
  assert.deepEqual((await f.save('allowed')).pair, pair);
});
