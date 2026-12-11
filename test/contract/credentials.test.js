// The credential lookup of the installed runtime as routes use it: `ctx.credentials.resolve(credentialRef(name))` answers
// `{ value, source }` or undefined; the managed file wins over the inherited environment, and a blank value is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local';
import { credentialRef, launchEnvironmentOf } from '../../dsh/sdk.js';

const NAME = 'HERMES_ROLES_CONTRACT_KEY';

async function mounted(documentText) {
  const home = await mkdtemp(join(tmpdir(), 'credentials-contract-'));
  const path = join(home, '.credentials.yaml');
  if (documentText !== undefined) { await writeFile(path, documentText); await chmod(path, 0o600); }
  const ctx = new Context();
  await ctx.plugin(LocalCredentialProvider, { path, dshHome: home, watch: false });
  await ctx.fiber.await();
  return { ctx, home, async close() { await ctx.fiber.dispose(); await rm(home, { recursive: true, force: true }); } };
}

test('a stored reference resolves to its value and names the layer that supplied it', async () => {
  const t = await mounted(`version: 1\nrefs:\n  ${NAME}: stored-value\n`);
  try {
    assert.deepEqual(await t.ctx.credentials.resolve(credentialRef(NAME)), { value: 'stored-value', source: 'file' });
  } finally { await t.close(); }
});

test('without a stored value the inherited environment answers, and a blank value is absent', async () => {
  const t = await mounted();
  try {
    assert.equal(await t.ctx.credentials.resolve(credentialRef(NAME)), undefined);
    process.env[NAME] = 'from-environment';
    assert.deepEqual(await t.ctx.credentials.resolve(credentialRef(NAME)), { value: 'from-environment', source: 'env' });
    process.env[NAME] = '';
    assert.equal(await t.ctx.credentials.resolve(credentialRef(NAME)), undefined, 'a blank never masquerades as a secret');
  } finally { delete process.env[NAME]; await t.close(); }
});

test('the managed store wins over the environment, as the owner expects of a key saved in the product', async () => {
  const t = await mounted(`version: 1\nrefs:\n  ${NAME}: stored-value\n`);
  try {
    process.env[NAME] = 'from-environment';
    assert.equal((await t.ctx.credentials.resolve(credentialRef(NAME))).value, 'stored-value');
  } finally { delete process.env[NAME]; await t.close(); }
});

test('describe says whether a reference is set without the value; a reference outside the grammar is refused by name', async () => {
  const t = await mounted(`version: 1\nrefs:\n  ${NAME}: stored-value\n`);
  try {
    const info = await t.ctx.credentials.describe(credentialRef(NAME));
    assert.equal(info.configured, true);
    assert.equal(JSON.stringify(info).includes('stored-value'), false);
    assert.throws(() => credentialRef('not a name'), /credential ref/u);
    assert.throws(() => credentialRef('has-dash'), /credential ref/u);
  } finally { await t.close(); }
});

test('the launch environment the routes fall back to answers by name, with the layer', () => {
  const ctx = { get: () => undefined };
  process.env[NAME] = 'from-environment';
  try { assert.deepEqual({ ...launchEnvironmentOf(ctx).get(NAME) }, { value: 'from-environment', source: 'process' }); }
  finally { delete process.env[NAME]; }
  assert.equal(launchEnvironmentOf(ctx).get(NAME), undefined);
});
