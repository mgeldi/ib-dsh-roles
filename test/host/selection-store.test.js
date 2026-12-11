import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Storage from '@deepseek-ai/dsh-storage';
import * as JsonStorage from '@deepseek-ai/dsh-storage-json';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { normalizeIb } from '../../sources/ib-catalog.js';
import { fixture as nativeFixture, prompt } from '../strata-models/native-fixture.mjs';
import { buildForkSeed } from '@deepseek-ai/dsh-session';

const subject = await import('../../selection-store.js').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});
const pair = (orchestrator = 'swift', implementer = 'coder') => ({ orchestrator, implementer });
const identity = (id = 'session-one', extra = {}) => ({ id, createdAt: 1000,
  cwd: '/workspace/project', isSeeded: false, parentSession: null, firstLiveSeq: 0, ...extra });

async function jsonFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'role-selection-'));
  let ctx, facility, domain, store;
  const reopen = async () => {
    if (domain) await domain.close();
    if (ctx) await ctx.fiber.dispose();
    ctx = new Context(); await ctx.plugin(Storage);
    await ctx.plugin(JsonStorage, { root }); await ctx.fiber.await();
    facility = new DomainFacility(ctx, { backend: 'json' });
    domain = await facility.open(subject.roleSelectionDomainSpec);
    store = new subject.RoleSelectionStore(domain);
    return store;
  };
  t.after(async () => { if (domain) await domain.close(); if (ctx) await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); });
  await reopen();
  return { root, reopen, get store() { return store; }, get domain() { return domain; } };
}

test('domain spec declares one validated, atomic global document with no session log writes', () => {
  assert.ok(subject.roleSelectionDomainSpec, 'selection domain declaration must exist');
  const spec = subject.roleSelectionDomainSpec;
  assert.equal(spec.layout, 'single');
  assert.equal(spec.version, 1);
  assert.deepEqual(spec.tables, {});
  assert.deepEqual(spec.global.initial, { version: 1, defaults: null, sessions: {} });
  assert.equal(spec.global.schema.safeParse(null).success, false);
  assert.equal(spec.global.schema.safeParse({ version: 1, defaults: { orchestrator: 'swift' }, sessions: {} }).success, false);
});

test('explicit choice persists session and new-session defaults together, preserving explicit null', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), first = identity();
  const record = await f.store.choose(first, pair('swift', null), { expectedRevision: 0, boundarySeq: 0 });
  assert.equal(record.revision, 1);
  assert.deepEqual(record.pair, pair('swift', null));
  assert.deepEqual(f.store.defaults(), pair('swift', null));
  assert.deepEqual(f.store.read(first).pair, pair('swift', null));
  assert.throws(() => { record.pair.implementer = 'coder'; }, TypeError);
  assert.throws(() => { f.store.defaults().orchestrator = 'changed'; }, TypeError);
  await f.reopen();
  assert.deepEqual(f.store.defaults(), pair('swift', null));
  assert.deepEqual(f.store.read(first).pair, pair('swift', null));
  assert.equal(f.store.read(first).revision, 1);
});

test('a pair with reasoning levels round-trips through a reopen; a pair without one stays valid and reads', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), first = identity();
  const leveled = { orchestrator: 'swift', implementer: 'coder', efforts: { orchestrator: 'high', implementer: 'low' } };
  const record = await f.store.choose(first, leveled, { expectedRevision: 0, boundarySeq: 0 });
  assert.deepEqual(record.pair, leveled);
  assert.deepEqual(f.store.defaults(), leveled);
  await f.reopen();
  assert.deepEqual(f.store.read(first).pair, leveled, 'the saved levels survive a reopen');
  assert.deepEqual(f.store.defaults(), leveled);
  // A pair without efforts still validates and reads, and the absent field stays absent.
  const plain = await f.store.choose(identity('plain'), pair('swift', 'coder'), { boundarySeq: 0 });
  assert.equal('efforts' in plain.pair, false);
  await f.reopen();
  assert.deepEqual(f.store.read(identity('plain')).pair, pair('swift', 'coder'));
  assert.equal('efforts' in f.store.read(identity('plain')).pair, false);
  assert.equal('efforts' in f.store.defaults(), false, 'the newest choice replaced the leveled defaults');
});

test('a changed level alone is a new revision, and a fork cut inherits the level of the chosen revision', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), parent = identity('parent');
  const first = await f.store.choose(parent, { orchestrator: 'swift', implementer: 'coder', efforts: { orchestrator: 'high' } }, { boundarySeq: 0 });
  assert.equal(first.revision, 1);
  const second = await f.store.choose(parent, { orchestrator: 'swift', implementer: 'coder', efforts: { orchestrator: 'low' } }, { boundarySeq: 5 });
  assert.equal(second.revision, 2, 'a changed level alone is a new revision');
  assert.deepEqual(second.pair.efforts, { orchestrator: 'low' });
  const atFirst = identity('fork-first', { isSeeded: true, parentSession: parent.id, firstLiveSeq: 3 });
  const record = await f.store.initializeFresh(atFirst, { source: 'fork', parentIdentity: parent, forkCut: 3 });
  assert.deepEqual(record.pair.efforts, { orchestrator: 'high' }, 'the fork inherits the level of the revision at the cut');
  const atSecond = identity('fork-second', { isSeeded: true, parentSession: parent.id, firstLiveSeq: 7 });
  const later = await f.store.initializeFresh(atSecond, { source: 'fork', parentIdentity: parent, forkCut: 7 });
  assert.deepEqual(later.pair.efforts, { orchestrator: 'low' }, 'a later cut inherits the newer level');
  await f.reopen();
  assert.deepEqual(f.store.read(atFirst).pair.efforts, { orchestrator: 'high' });
  assert.deepEqual(f.store.read(atSecond).pair.efforts, { orchestrator: 'low' });
});

test('new roots snapshot the last choice while reads, resume, restart and empty legacy sessions never adopt it', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), old = identity('old'), fresh = identity('fresh'), legacy = identity('legacy');
  await f.store.choose(old, pair('swift', 'coder'), { boundarySeq: 0 });
  const first = await f.store.initializeFresh(fresh, { source: 'startup' });
  assert.deepEqual(first.pair, pair('swift', 'coder'));
  await f.store.choose(undefined, pair('other', null));
  const before = await readFile(join(f.root, 'hermes_role_selection.json'), 'utf8');
  assert.deepEqual(f.store.read(old).pair, pair('swift', 'coder'));
  assert.deepEqual(f.store.read(fresh).pair, pair('swift', 'coder'));
  assert.equal(f.store.read(legacy), undefined);
  assert.equal(await f.store.initializeFresh(legacy, { source: 'resume' }), undefined);
  assert.equal(await f.store.initializeFresh(identity('unknown'), { source: 'unknown' }), undefined);
  assert.deepEqual((await f.store.initializeFresh(old, { source: 'resume' })).pair, pair('swift', 'coder'));
  assert.equal(await readFile(join(f.root, 'hermes_role_selection.json'), 'utf8'), before, 'reads and resumes must be side-effect free');
  await f.reopen();
  assert.equal(await f.store.initializeFresh(legacy, { source: 'resume' }), undefined);
  assert.deepEqual(f.store.read(fresh).pair, pair('swift', 'coder'));
  assert.deepEqual((await f.store.initializeFresh(identity('newest'), { source: 'startup' })).pair, pair('other', null));
});

test('a startup without defaults or a subagent startup stays unmanaged', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t);
  assert.equal(await f.store.initializeFresh(identity(), { source: 'startup' }), undefined);
  await f.store.choose(undefined, pair());
  assert.equal(await f.store.initializeFresh(identity('child', { origin: 'subagent', delegationDepth: 1 }), { source: 'startup' }), undefined);
  assert.equal(await f.store.initializeFresh(identity('lineage', { parentSession: 'parent' }), { source: 'startup' }), undefined);
});

test('serialized choices through multiple facades preserve independent sessions and reject stale revision edits', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), one = identity('one'), two = identity('two');
  const another = new subject.RoleSelectionStore(f.domain);
  await Promise.all([f.store.choose(one, pair('swift', null), { boundarySeq: 0 }),
    another.choose(two, pair('other', 'coder'), { boundarySeq: 0 })]);
  assert.deepEqual(f.store.read(one).pair, pair('swift', null));
  assert.deepEqual(f.store.read(two).pair, pair('other', 'coder'));
  assert.deepEqual(f.store.defaults(), pair('other', 'coder'));
  const results = await Promise.allSettled([
    f.store.choose(one, pair('next', null), { expectedRevision: 1, boundarySeq: 2 }),
    another.choose(one, pair('stale', null), { expectedRevision: 1, boundarySeq: 2 }),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, 'revision-conflict');
  assert.deepEqual(f.store.read(one).pair, pair('next', null));
  assert.deepEqual(f.store.defaults(), pair('next', null));
});

test('failed native durable write changes neither defaults nor session and does not poison the queue', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const ctx = new Context(); await ctx.plugin(Storage);
  let global = null, fail = false, writes = 0;
  const backend = { close: async () => {}, kv: { open: async () => ({
    loadAll: async () => ({ tables: {}, global }), close: async () => {},
    setGlobal: async value => { writes++; if (fail) throw new Error('fixture disk failure'); global = structuredClone(value); },
  }) } };
  const unregister = ctx.storage.backend.register('faulty', backend);
  const domain = await new DomainFacility(ctx, { backend: 'faulty' }).open(subject.roleSelectionDomainSpec);
  t.after(async () => { await domain.close(); unregister(); await ctx.fiber.dispose(); });
  const store = new subject.RoleSelectionStore(domain), first = identity();
  await store.choose(first, pair('swift', null), { boundarySeq: 0 });
  const durable = structuredClone(global); fail = true;
  await assert.rejects(store.choose(first, pair('failed', 'coder'), { expectedRevision: 1, boundarySeq: 2 }), /fixture disk failure/);
  assert.deepEqual(global, durable);
  assert.deepEqual(store.read(first).pair, pair('swift', null));
  assert.deepEqual(store.defaults(), pair('swift', null));
  fail = false;
  await store.choose(first, pair('recovered', null), { expectedRevision: 1, boundarySeq: 2 });
  assert.equal(store.read(first).revision, 2);
  assert.deepEqual(store.defaults(), pair('recovered', null));
  assert.equal(writes, 3);
});

test('queued writes capture the admitted pair and identity rather than later caller mutations', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), first = identity(), selected = pair('admitted', null);
  const saved = f.store.choose(first, selected, { boundarySeq: 0 });
  selected.orchestrator = 'mutated'; first.cwd = '/workspace/mutated';
  assert.deepEqual((await saved).pair, pair('admitted', null));
  assert.deepEqual(f.store.read(identity()).pair, pair('admitted', null));
  assert.deepEqual(f.store.defaults(), pair('admitted', null));
});

test('identity reuse is rejected and orphaned model keys survive restart unchanged', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), first = identity();
  assert.deepEqual(normalizeIb({ models: { models: [{ key: 'model-removed-later', available: true, artifact_available: true, availability: 'available' }] } }).models.map(item => item.key), ['model-removed-later']);
  await f.store.choose(first, pair('model-removed-later', null), { boundarySeq: 0 });
  const filename = join(f.root, 'hermes_role_selection.json');
  const before = await readFile(filename, 'utf8');
  assert.deepEqual(normalizeIb({ models: { default_model: 'replacement', models: [
    { key: 'model-removed-later', available: false, artifact_available: false, availability: 'missing' },
    { key: 'replacement', available: true, artifact_available: true, availability: 'available' },
  ] } }).models.map(item => item.key), ['replacement']);
  assert.deepEqual(f.store.read(first).pair, pair('model-removed-later', null));
  assert.deepEqual(f.store.defaults(), pair('model-removed-later', null));
  assert.equal(await readFile(filename, 'utf8'), before, 'catalog filtering must not rewrite saved choices');
  await f.reopen();
  assert.deepEqual(f.store.read(first).pair, pair('model-removed-later', null));
  for (const changed of [identity(first.id, { createdAt: 1001 }), identity(first.id, { cwd: '/workspace/reused' }),
    identity(first.id, { firstLiveSeq: 1 }), identity(first.id, { isSeeded: true, parentSession: 'another' })]) {
    assert.throws(() => f.store.read(changed), error => error.code === 'identity-conflict');
    await assert.rejects(f.store.choose(changed, pair()), error => error.code === 'identity-conflict');
  }
  assert.deepEqual(f.store.defaults(), pair('model-removed-later', null));
});

test('forks inherit their parent revision at the exact cut, never current global defaults', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), parent = identity('parent');
  await f.store.choose(parent, pair('old', null), { boundarySeq: 0 });
  await f.store.choose(parent, pair('middle', 'coder'), { boundarySeq: 5 });
  await f.store.choose(parent, pair('latest', 'other-worker'), { boundarySeq: 12 });
  await f.store.choose(undefined, pair('unrelated-default', null));
  const child = identity('fork', { isSeeded: true, parentSession: parent.id, firstLiveSeq: 7 });
  const record = await f.store.initializeFresh(child, { source: 'fork', parentIdentity: parent, forkCut: 7 });
  assert.deepEqual(record.pair, pair('middle', 'coder'));
  assert.deepEqual(f.store.defaults(), pair('unrelated-default', null), 'implicit fork creation never changes new-session defaults');
  const equal = identity('equal', { isSeeded: true, parentSession: parent.id, firstLiveSeq: 5 });
  assert.deepEqual((await f.store.initializeFresh(equal, { source: 'fork', parentIdentity: parent, forkCut: 5 })).pair, pair('middle', 'coder'));
  await f.reopen();
  assert.deepEqual(f.store.read(child).pair, pair('middle', 'coder'));
});

test('unproven forks and choices without event boundaries stay unmanaged', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), parent = identity('parent');
  await f.store.choose(parent, pair('old', null), { boundarySeq: 0 });
  await f.store.choose(undefined, pair('default', null));
  const make = id => identity(id, { isSeeded: true, parentSession: parent.id, firstLiveSeq: 7 });
  for (const [id, options] of [
    ['missing-cut', { source: 'fork', parentIdentity: parent }],
    ['wrong-cut', { source: 'fork', parentIdentity: parent, forkCut: 8 }],
    ['missing-parent', { source: 'fork', forkCut: 7 }],
    ['unmanaged-parent', { source: 'fork', parentIdentity: identity('absent'), forkCut: 7 }],
  ]) assert.equal(await f.store.initializeFresh(make(id), options), undefined);
  await f.store.choose(parent, pair('unknown-boundary', null));
  assert.equal(await f.store.initializeFresh(make('ambiguous'), { source: 'fork', parentIdentity: parent, forkCut: 7 }), undefined);
  assert.deepEqual(f.store.defaults(), pair('unknown-boundary', null));
});

test('history timestamps disambiguate same-boundary fork revisions when a cut time is supplied', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), parent = identity('parent'); let now = 100;
  const store = new subject.RoleSelectionStore(f.domain, { now: () => now });
  await store.choose(parent, pair('before', null), { boundarySeq: 0 });
  now = 200; await store.choose(parent, pair('after', 'coder'), { boundarySeq: 0 });
  const child = identity('fork', { isSeeded: true, parentSession: parent.id, firstLiveSeq: 0 });
  assert.deepEqual((await store.initializeFresh(child, { source: 'fork', parentIdentity: parent, forkCut: { seq: 0, at: 150 } })).pair, pair('before', null));
});

test('invalid pairs and regressing boundaries reject without writing durable state', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t), first = identity();
  for (const broken of [{ orchestrator: 'swift' }, { orchestrator: '', implementer: null },
    { orchestrator: 'swift', implementer: undefined }, { orchestrator: 'swift', implementer: 1 },
    { orchestrator: 'swift', implementer: null, extra: true },
    { orchestrator: 'swift', implementer: null, efforts: { orchestrator: '' } },
    { orchestrator: 'swift', implementer: null, efforts: { orchestrator: 'x'.repeat(65) } },
    { orchestrator: 'swift', implementer: null, efforts: { orchestrator: 'high\nlow' } },
    { orchestrator: 'swift', implementer: null, efforts: { orchestrator: 'high\u007f' } },
    { orchestrator: 'swift', implementer: null, efforts: { extra: 'high' } }]) await assert.rejects(f.store.choose(first, broken));
  assert.equal(f.store.defaults(), null);
  assert.equal(f.store.read(first), undefined);
  await f.store.choose(first, pair(), { boundarySeq: 5 });
  await assert.rejects(f.store.choose(first, pair('later'), { boundarySeq: 4 }), error => error.code === 'boundary-regression');
  assert.equal(f.store.read(first).revision, 1);
});

test('corrupt stored global fails native reopen instead of resetting user choices', async t => {
  assert.equal(typeof subject.RoleSelectionStore, 'function');
  const f = await jsonFixture(t);
  await f.store.choose(identity(), pair(), { boundarySeq: 0 });
  await f.domain.close();
  const filename = join(f.root, 'hermes_role_selection.json');
  const document = JSON.parse(await readFile(filename, 'utf8'));
  document.global.defaults.implementer = undefined;
  await writeFile(filename, JSON.stringify(document));
  await assert.rejects(f.reopen(), error => error.code === 'invalid-record');
});

test('actual native persistence/resume changes lifecycle offsets while retaining durable pair identity', async t => {
  assert.equal(typeof subject.identityOf, 'function');
  const storage = await jsonFixture(t);
  const f = await nativeFixture({ pin: false, includeSubagent: false, parentProgram: () => [] });
  try {
    const original = await f.agent('native-restored-selection');
    const before = subject.identityOf(original.session);
    await storage.store.choose(before, pair('swift', null), { boundarySeq: original.session.seq });
    await prompt(f.ctx, original, 'Offline scripted persistence fixture.');
    await f.ctx.sessions.flush(original.session);
    const originalLiveOffset = original.session.firstLiveSeq;
    await f.handles[0].dispose();
    await storage.reopen();
    const resumed = await f.ctx.agents.resume({ resumeSessionId: original.id,
      agentOptions: { provider: 'baseline', model: 'hermes-brain' } });
    f.handles.push(resumed);
    assert.ok(resumed.agent.session.firstLiveSeq > originalLiveOffset, 'native restore uses its complete log as constructor seed');
    assert.equal(resumed.agent.session.inheritedEventCount, 0);
    const after = subject.identityOf(resumed.agent.session);
    assert.deepEqual(subject.normalizeIdentity(after), subject.normalizeIdentity(before), 'durable identity must not use the process-local constructor offset');
    assert.deepEqual(storage.store.read(after).pair, pair('swift', null));
    assert.deepEqual(storage.store.defaults(), pair('swift', null));
  } finally { await f.dispose(); }
});

test('actual native seeded fork preserves its durable cut and pair across constructor markers and resume', async t => {
  const storage = await jsonFixture(t);
  const f = await nativeFixture({ pin: false, includeSubagent: false, parentProgram: () => [] });
  try {
    const parent = await f.agent('native-fork-parent');
    await prompt(f.ctx, parent, 'Offline scripted parent fixture.');
    const snapshot = await f.ctx.sessionQuery.readSession(parent.id);
    const cut = snapshot.events.length;
    const handle = await f.ctx.agents.create({ sessionId: 'native-fork-choice', seed: buildForkSeed(snapshot.events, cut - 1),
      inheritedEventCount: cut, meta: { cwd: f.root, isSeeded: true, parentSession: parent.id },
      agentOptions: { provider: 'baseline', model: 'hermes-brain' } });
    f.handles.push(handle);
    const fork = handle.agent;
    assert.ok(fork.session.firstLiveSeq > cut, 'the native fork seed includes child-owned marker/closers after the inherited cut');
    const before = subject.identityOf(fork.session);
    assert.equal(before.firstLiveSeq, cut, 'persisted identity uses the inherited cut, despite its legacy field name');
    await storage.store.choose(before, pair('coder', null), { boundarySeq: fork.session.seq });
    await prompt(f.ctx, fork, 'Offline scripted child fixture.');
    await f.ctx.sessions.flush(fork.session); await handle.dispose(); await storage.reopen();
    const resumed = await f.ctx.agents.resume({ resumeSessionId: fork.id, agentOptions: { provider: 'baseline', model: 'hermes-brain' } });
    f.handles.push(resumed);
    assert.ok(resumed.agent.session.firstLiveSeq > cut);
    assert.equal(resumed.agent.session.inheritedEventCount, cut);
    const after = subject.identityOf(resumed.agent.session);
    assert.deepEqual(subject.normalizeIdentity(after), subject.normalizeIdentity(before));
    assert.deepEqual(storage.store.read(after).pair, pair('coder', null));
  } finally { await f.dispose(); }
});
