// The shapes of the installed runtime that need no running dsh: what `doctor` reports under "runtime shapes".
import test from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIME_SHAPE_IDS, TESTED_VERSIONS, probeRuntime, runtimeVersion } from '../../dsh/probe.js';

test('the installed runtime is a tested version', async () => {
  assert.ok(TESTED_VERSIONS.includes(await runtimeVersion()));
});

for (const id of RUNTIME_SHAPE_IDS) {
  test(`runtime shape ${id} is intact`, async () => {
    const { failures } = await probeRuntime();
    const failure = failures.find(item => item.id === id);
    assert.equal(failure, undefined, failure && `${failure.need} (used by ${failure.usedBy})`);
  });
}
