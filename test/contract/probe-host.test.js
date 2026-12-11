// The start-up probe against a context built from the REAL services of the installed runtime (the profile's native
// fixture plus the typert registry, the storage domain, the credential provider), with one stand-in for the sibling
// package's `hermesRouting`. Everything the probe checks on a context is then a shape of dsh itself, not of a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import Storage from '@deepseek-ai/dsh-storage';
import * as JsonStorage from '@deepseek-ai/dsh-storage-json';
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local';
import { fixture } from '../strata-models/native-fixture.mjs';
import { SHAPES, HostProbeError, assertHost, probeHost, runtimeVersion } from '../../dsh/probe.js';

class StandInRouting extends Service {
  router = {};
  constructor(ctx) { super(ctx, 'hermesRouting'); }
  registerModelKeys() { return () => {}; }
}

async function world(t, { routing = true } = {}) {
  const f = await fixture({ includeSubagent: false, parentProgram: () => [] });
  const root = await mkdtemp(join(tmpdir(), 'probe-contract-'));
  t.after(async () => { await f.dispose(); await rm(root, { recursive: true, force: true }); });
  const { ctx } = f;
  await ctx.plugin(Storage);
  await ctx.plugin(JsonStorage, { root });
  await ctx.plugin(StorageDomain, { backend: 'json' });
  await ctx.plugin(TypertRegistry);
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), dshHome: root, watch: false });
  if (routing) await ctx.plugin(StandInRouting);
  await ctx.fiber.await();
  return f;
}

test('every shape of the context is intact in the installed runtime, with and without a live agent', async t => {
  const f = await world(t);
  const idle = await probeHost(f.ctx);
  assert.deepEqual(idle, { version: await runtimeVersion(), tested: true, failures: [] });
  await f.agent('probe-agent');
  assert.equal(f.ctx.agents.list().length, 1);
  assert.deepEqual((await probeHost(f.ctx)).failures, []);
  assert.deepEqual(await assertHost(f.ctx), { version: await runtimeVersion(), tested: true, failures: [] });
});

test('the probe leaves no registration behind: the projection it used is released', async t => {
  const f = await world(t);
  await probeHost(f.ctx);
  const session = (await f.agent('after-probe')).session;
  assert.equal(f.ctx.sessionProjections.stateOf(session, 'hermes-roles-probe'), undefined);
});

test('a service the runtime does not have is named, with every other missing one, in one error', async t => {
  const f = await world(t, { routing: false });
  await assert.rejects(assertHost(f.ctx), error => {
    assert.ok(error instanceof HostProbeError);
    assert.deepEqual(error.failures.map(failure => failure.id), ['hermesRouting']);
    assert.match(error.message, /hermes-roles: not started, dsh \S+ lacks a shape the plugin needs:\n {2}- hermesRouting: .*\(used by sources\/ib-source\.js\)/u);
    return true;
  });
});

test('the shape table names a file that exists in this package for each shape', async () => {
  const { stat } = await import('node:fs/promises');
  for (const shape of SHAPES) await stat(new URL(`../../${shape.usedBy}`, import.meta.url)).catch(() => assert.fail(`${shape.id}: ${shape.usedBy} is not a file of this package`));
});
