// The storage domain of the installed runtime, with the plugin's own declaration (selection-store.js): the facility
// accepts it, a write is durable across a reopen, the file is the one the owner's backups hold, a broken file is refused by name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Storage from '@deepseek-ai/dsh-storage';
import * as JsonStorage from '@deepseek-ai/dsh-storage-json';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { RoleSelectionStore, roleSelectionDomainSpec } from '../../selection-store.js';

const pair = (orchestrator, implementer = null) => ({ orchestrator, implementer });
const identity = (id = 'contract-session') => ({ id, createdAt: 1000, cwd: '/workspace/project', isSeeded: false, parentSession: null, firstLiveSeq: 0 });

async function open(root) {
  const ctx = new Context();
  await ctx.plugin(Storage);
  await ctx.plugin(JsonStorage, { root });
  await ctx.fiber.await();
  const domain = await new DomainFacility(ctx, { backend: 'json' }).open(roleSelectionDomainSpec);
  return { ctx, domain, store: new RoleSelectionStore(domain), async close() { await domain.close(); await ctx.fiber.dispose(); } };
}

async function withRoot(body) {
  const root = await mkdtemp(join(tmpdir(), 'domain-contract-'));
  try { return await body(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('the facility accepts the plugin\'s declaration and starts from its initial document', async () => withRoot(async root => {
  const first = await open(root);
  try {
    assert.equal(first.store.defaults(), null);
    assert.equal(first.store.read(identity()), undefined);
  } finally { await first.close(); }
}));

test('a choice is durable: it survives a close and a reopen, in the file named after the domain', async () => withRoot(async root => {
  const first = await open(root);
  await first.store.choose(identity(), pair('role:planner', 'cloud:opus-5-5'), { expectedRevision: 0, boundarySeq: 0 });
  await first.close();
  const file = JSON.parse(await readFile(join(root, 'hermes_role_selection.json'), 'utf8'));
  assert.deepEqual(file.unit, { name: 'hermes_role_selection', version: 1 });
  assert.equal(file.global.version, 1);
  assert.deepEqual(Object.keys(file.global.sessions), ['contract-session']);
  const second = await open(root);
  try {
    assert.deepEqual(second.store.read(identity()).pair, pair('role:planner', 'cloud:opus-5-5'));
    assert.deepEqual(second.store.defaults(), pair('role:planner', 'cloud:opus-5-5'));
  } finally { await second.close(); }
}));

test('a stored document that fails its schema is refused when the domain opens, with the code the plugin can name', async () => withRoot(async root => {
  const first = await open(root);
  await first.store.choose(identity(), pair('alpha'), { expectedRevision: 0, boundarySeq: 0 });
  await first.close();
  const path = join(root, 'hermes_role_selection.json');
  const file = JSON.parse(await readFile(path, 'utf8'));
  file.global.sessions['contract-session'].pair = { orchestrator: 'alpha', implementer: 'x', extra: true };
  await writeFile(path, JSON.stringify(file));
  await assert.rejects(open(root), error => error.name === 'DomainError' && error.code === 'invalid-record');
}));
