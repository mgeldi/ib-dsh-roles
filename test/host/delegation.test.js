import test from 'node:test';
import assert from 'node:assert/strict';
import * as RoleSerial from '../../delegation.js';
import { fixture, prompt, twoChildren, MODEL } from './policy-fixture.mjs';

test('new role-only gate serializes native managed children when generic Hermes role mode is active', async () => {
  const f = await fixture({ serialPlugin: RoleSerial, defaults: { orchestrator: 'swift', implementer: 'ninfer' }, parentProgram: twoChildren });
  try {
    const parent = await f.agent('active-serial'); await prompt(f.ctx, parent);
    assert.equal(f.adapter.workerPeak, 1);
  } finally { await f.dispose(); }
});

test('new role-only gate leaves historical cloud-native parallel children unchanged', async () => {
  const f = await fixture({ serialPlugin: RoleSerial, parentProgram: twoChildren });
  try {
    const parent = await f.agent('legacy-parallel'); await prompt(f.ctx, parent);
    assert.equal(f.adapter.workerPeak, 2);
    assert.equal(f.roles.recordFor(parent), undefined);
  } finally { await f.dispose(); }
});

test('saved role pair with an explicit cloud selection bypasses new FIFO admission and keeps native parallel behavior', async () => {
  const f = await fixture({ serialPlugin: RoleSerial, defaults: { orchestrator: 'swift', implementer: 'ninfer' }, parentProgram: twoChildren, pin: false });
  try {
    const parent = await f.agent('cloud-parallel');
    f.roles.modes.set(parent.id, false); f.roles.nativeChoices.set(parent.id, { provider: 'baseline', model: MODEL });
    await f.ctx.parallel('hermes-roles/changed', parent.id);
    await prompt(f.ctx, parent); assert.equal(f.adapter.workerPeak, 2);
  } finally { await f.dispose(); }
});
