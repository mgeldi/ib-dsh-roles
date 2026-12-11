const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createRoleClient, failureKind, isHermesSelection, showHermesRoles } = require('../../client/state.cjs');

const fixture = name => JSON.parse(readFileSync(join(__dirname, '../fixtures', `state-${name}.json`), 'utf8'));
const pair = { orchestrator: 'role:planner', implementer: 'role:coder' };
const state = (patch = {}) => ({ ...fixture('roles'), pair, defaults: pair, revision: 2, busy: false, ...patch });
const ok = value => ({ ok: true, value });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const single = { orchestrator: 'role:planner', implementer: null };

test('reads, navigation and refreshing never write a pair or defaults', async () => {
  const reads = [], writes = [];
  const client = createRoleClient({ get: async request => { reads.push(request); return ok(state()); }, set: async request => { writes.push(request); return ok(state()); } });
  await client.scope('old-session').load();
  await client.scope().load();
  await client.scope('old-session').load({ force: true });
  assert.deepEqual(reads, [{ sessionId: 'old-session' }, {}, { sessionId: 'old-session' }]);
  assert.equal(writes.length, 0);
});

test('apply sends the whole pair with the session revision; only the durable answer replaces the saved state', async () => {
  const pending = deferred(), writes = [];
  const client = createRoleClient({ get: async () => ok(state()), set: request => { writes.push(request); return pending.promise; } });
  const scope = client.scope('history');
  await scope.load();
  const save = scope.apply(single);
  assert.equal(scope.getSnapshot().saving, true);
  assert.deepEqual(scope.getSnapshot().value.pair, pair, 'the displayed pair is still the saved one');
  assert.deepEqual(writes, [{ sessionId: 'history', pair: single, expectedRevision: 2 }]);
  pending.resolve(ok(state({ pair: single, revision: 3 })));
  assert.equal(await save, true);
  assert.equal(scope.getSnapshot().value.pair.implementer, null);
  assert.equal(scope.getSnapshot().saving, false);
  assert.equal(scope.getSnapshot().saved, true);
});

test('a second click while saving cannot issue a second write', async () => {
  const pending = deferred(); let writes = 0;
  const scope = createRoleClient({ get: async () => ok(state()), set: () => { writes++; return pending.promise; } }).scope('s');
  await scope.load();
  const first = scope.apply(single);
  assert.equal(await scope.apply({ orchestrator: 'role:coder', implementer: null }), false);
  assert.equal(writes, 1);
  pending.resolve(ok(state({ pair: single, revision: 3 })));
  await first;
});

test('a failed save keeps the saved pair, names the kind and hides every transport detail', async () => {
  const scope = createRoleClient({ get: async () => ok(state()), set: async () => ({ ok: false, error: { code: 'disk-error', message: '/private/model/weights password=secret' } }) }).scope('s');
  await scope.load();
  assert.equal(await scope.apply(single), false);
  assert.deepEqual(scope.getSnapshot().value.pair, pair);
  assert.equal(scope.getSnapshot().saved, false);
  assert.equal(scope.getSnapshot().saving, false);
  assert.equal(scope.getSnapshot().error, 'save');
  assert.doesNotMatch(JSON.stringify(scope.getSnapshot()), /private|password|secret/);
});

test('error codes become the kinds the dialog has a sentence for', () => {
  assert.equal(failureKind({ code: 'revision-conflict' }, true), 'conflict');
  for (const code of ['busy', 'session-busy', 'session/writer-held']) assert.equal(failureKind({ code }, true), 'busy');
  for (const code of ['unavailable-model', 'model-unavailable', 'slot-not-allowed', 'choice-unavailable', 'unavailable-effort']) assert.equal(failureKind({ code }, true), 'unavailable');
  assert.equal(failureKind({ code: 'x' }, true), 'save');
  assert.equal(failureKind({ code: 'x' }, false), 'load');
  assert.equal(failureKind(undefined, false), 'load');
});

test('a failed read says load; the last good state stays', async () => {
  let fail = false;
  const scope = createRoleClient({ get: async () => (fail ? { ok: false, error: { code: 'x' } } : ok(state())), set: async () => ok(state()) }).scope('s');
  const first = createRoleClient({ get: async () => ({ ok: false, error: { code: 'x', message: '/home/user' } }), set: async () => ok(state()) }).scope('t');
  await first.load();
  assert.equal(first.getSnapshot().status, 'error');
  assert.equal(first.getSnapshot().error, 'load');
  await scope.load();
  fail = true;
  await scope.load({ force: true });
  assert.equal(scope.getSnapshot().status, 'ready');
  assert.equal(scope.getSnapshot().error, 'load');
  assert.deepEqual(scope.getSnapshot().value.pair, pair);
});

test('a late answer of one conversation cannot replace another conversation', async () => {
  const old = deferred();
  const client = createRoleClient({ get: request => request.sessionId === 'old' ? old.promise : Promise.resolve(ok(state({ pair: single }))), set: async () => ok(state()) });
  const first = client.scope('old'), second = client.scope('new');
  const firstRead = first.load(); await second.load();
  old.resolve(ok(state())); await firstRead;
  assert.deepEqual(second.getSnapshot().value.pair, single);
  assert.equal(client.scope('new'), second);
});

test('an earlier read cannot overwrite a saved pair; reads coalesce and wait while a save runs', async () => {
  const refresh = deferred(), save = deferred(); let reads = 0;
  const scope = createRoleClient({ get: () => ++reads === 1 ? Promise.resolve(ok(state())) : refresh.promise, set: () => save.promise }).scope('s');
  await scope.load();
  const reading = scope.load({ force: true });
  const readingAgain = scope.load({ force: true });
  await Promise.resolve();
  assert.equal(reads, 2);
  const writing = scope.apply(single);
  assert.equal(await scope.load({ force: true }), false, 'no read while saving');
  save.resolve(ok(state({ pair: single, revision: 3 }))); await writing;
  refresh.resolve(ok(state())); await Promise.all([reading, readingAgain]);
  assert.equal(scope.getSnapshot().value.pair.implementer, null);
  assert.equal(scope.getSnapshot().value.revision, 3);
});

test('snapshots are cached, frozen copies that suit useSyncExternalStore', async () => {
  const response = state(); const scope = createRoleClient({ get: async () => ok(response), set: async () => ok(response) }).scope('s');
  assert.equal(scope.getSnapshot(), scope.getSnapshot());
  let notifications = 0; const dispose = scope.subscribe(() => notifications++);
  await scope.load();
  const snapshot = scope.getSnapshot();
  assert.equal(snapshot, scope.getSnapshot());
  assert.ok(Object.isFrozen(snapshot.value.groups[0].entries[0].slots));
  assert.ok(Object.isFrozen(snapshot.value.pair));
  assert.notEqual(snapshot.value, response);
  assert.equal(notifications, 2); dispose();
  assert.equal(scope.observed(), false);
});

test('ordinary reads are cached for 30 seconds; a forced read is not', async () => {
  let clock = 0, reads = 0;
  const scope = createRoleClient({ get: async () => { reads++; return ok(state()); }, set: async () => ok(state()) }, { now: () => clock }).scope('s');
  await scope.load(); await scope.load(); assert.equal(reads, 1);
  clock = 29999; await scope.load(); assert.equal(reads, 1);
  clock = 30001; await scope.load(); assert.equal(reads, 2);
  await scope.load({ force: true }); assert.equal(reads, 3);
});

test('applying the saved pair again is no write; a broken pair, a busy conversation and a missing state are refused', async () => {
  const writes = [];
  const busy = createRoleClient({ get: async () => ok(state({ busy: true })), set: async request => { writes.push(request); return ok(state()); } }).scope('b');
  const scope = createRoleClient({ get: async () => ok(state()), set: async request => { writes.push(request); return ok(state()); } }).scope('s');
  assert.equal(await scope.apply(single), false, 'before the first read');
  await scope.load(); await busy.load();
  assert.equal(await scope.apply(pair), true);
  assert.equal(await busy.apply(single), false);
  for (const bad of [null, {}, { orchestrator: '', implementer: null }, { orchestrator: 'x' }, { orchestrator: 'x', implementer: '' }, { orchestrator: null, implementer: null }]) assert.equal(await scope.apply(bad), false, JSON.stringify(bad));
  assert.deepEqual(writes, []);
});

test('the pair may carry the reasoning levels; the same levels are no write, broken ones are refused', async () => {
  const writes = [];
  const saved = { orchestrator: 'role:planner', implementer: 'role:coder', efforts: { orchestrator: 'high' } };
  const scope = createRoleClient({ get: async () => ok(state({ pair: saved, defaults: saved })), set: async request => { writes.push(request); return ok(state({ pair: request.pair, defaults: request.pair })); } }).scope('s');
  await scope.load();
  assert.equal(await scope.apply(saved), true, 'the saved pair with the same levels is no write');
  assert.equal(writes.length, 0);
  const changed = { orchestrator: 'role:planner', implementer: 'role:coder', efforts: { orchestrator: 'max' } };
  assert.equal(await scope.apply(changed), true);
  assert.deepEqual(writes.at(-1), { sessionId: 's', pair: changed, expectedRevision: 2 }, 'apply sends the pair as given, efforts included');
  // a level that differs from the saved ones is a change even when the picks are the same
  assert.equal(await scope.apply({ ...saved, efforts: { orchestrator: 'low' } }), true);
  assert.deepEqual(writes.at(-1).pair.efforts, { orchestrator: 'low' });
  for (const bad of [
    { orchestrator: 'x', implementer: null, efforts: { orchestrator: '' } },
    { orchestrator: 'x', implementer: null, efforts: { worker: 'high' } },
    { orchestrator: 'x', implementer: null, efforts: { orchestrator: 5 } },
    { orchestrator: 'x', implementer: null, efforts: { implementer: null } },
    { orchestrator: 'x', implementer: null, efforts: 'high' },
    { orchestrator: 'x', implementer: null, efforts: ['high'] },
  ]) assert.equal(await scope.apply(bad), false, JSON.stringify(bad));
  assert.equal(writes.length, 2);
});

test('the start screen saves the default only: no session, no revision; other conversations stay as they are', async () => {
  const writes = [];
  const client = createRoleClient({ get: async request => ok(state(request.sessionId ? {} : { pair: null })), set: async request => { writes.push(request); return ok(state({ defaults: request.pair, pair: null })); } });
  const existing = client.scope('existing'), hero = client.scope(); await existing.load(); await hero.load();
  assert.equal(await hero.apply(single), true);
  assert.deepEqual(writes, [{ pair: single }]);
  assert.deepEqual(existing.getSnapshot().value.pair, pair);
});

test('a start screen with a default and no pair of its own treats the default as saved', async () => {
  const writes = [];
  const scope = createRoleClient({ get: async () => ok(state({ pair: null })), set: async request => { writes.push(request); return ok(state()); } }).scope();
  await scope.load();
  assert.equal(await scope.apply(pair), true, 'the default again is no change');
  assert.equal(writes.length, 0);
});

test('a conversation without a pair saves its first pair with the revision it has', async () => {
  const writes = [], selected = { orchestrator: 'role:coder', implementer: null };
  const scope = createRoleClient({ get: async () => ok(state({ managed: false, legacy: true, pair: null, revision: 0 })), set: async request => { writes.push(request); return ok(state({ pair: selected, defaults: selected, revision: 1 })); } }).scope('legacy');
  await scope.load();
  assert.equal(scope.getSnapshot().value.pair, null);
  assert.equal(writes.length, 0);
  assert.equal(await scope.apply(selected), true);
  assert.deepEqual(writes, [{ sessionId: 'legacy', pair: selected, expectedRevision: 0 }]);
  assert.deepEqual(scope.getSnapshot().value.pair, selected);
  assert.equal(scope.getSnapshot().value.managed, true);
});

test('a successful conversation save updates the cached start screen default and no other conversation', async () => {
  const selected = { orchestrator: 'role:coder', implementer: null }; const stale = deferred();
  let globals = 0;
  const client = createRoleClient({ get: request => request.sessionId || globals++ === 0 ? Promise.resolve(ok(state())) : stale.promise,
    set: async () => ok(state({ pair: selected, defaults: selected, revision: 3 })) });
  const hero = client.scope(), current = client.scope('current'), history = client.scope('history');
  await Promise.all([hero.load(), current.load(), history.load()]);
  const refreshing = hero.load({ force: true });
  await current.apply(selected);
  assert.deepEqual(hero.getSnapshot().value.pair, selected);
  assert.deepEqual(history.getSnapshot().value.pair, pair);
  stale.resolve(ok(state())); await refreshing;
  assert.deepEqual(hero.getSnapshot().value.defaults, selected);
});

test('refreshObserved reads only the seats somebody watches; dispose ends everything', async () => {
  let reads = 0;
  const client = createRoleClient({ get: async () => { reads++; return ok(state()); }, set: async () => ok(state()) });
  const watched = client.scope('a'); client.scope('b');
  const stop = watched.subscribe(() => {});
  await client.refreshObserved();
  assert.equal(reads, 1);
  stop();
  await client.refreshObserved();
  assert.equal(reads, 1);
  const seat = client.scope('c');
  client.dispose();
  assert.equal(await seat.load(), false);
  assert.equal(await seat.apply(single), false);
});

test('the button belongs to the generic Inference Brain entry and the plugin\'s own routes', () => {
  const hermes = { provider: 'hermesbrain', model: 'hermes-brain' };
  assert.equal(isHermesSelection(hermes), true);
  assert.equal(isHermesSelection({ provider: 'hermesbrain-role-abc', model: 'hermes-brain' }), true);
  assert.equal(isHermesSelection({ provider: 'hermesbrain-role-', model: 'hermes-brain' }), false);
  assert.equal(isHermesSelection({ provider: 'openai', model: 'hermes-brain' }), false);
  assert.equal(isHermesSelection({ provider: 'hermesbrain', model: 'other' }), false);
  assert.equal(showHermesRoles({ current: hermes, pending: null }), true);
  assert.equal(showHermesRoles({ current: hermes, pending: { provider: 'openai', model: 'gpt' } }), false);
  assert.equal(showHermesRoles({ current: { provider: 'openai', model: 'gpt' }, pending: null }), false);
  assert.equal(showHermesRoles(undefined), false);
});
