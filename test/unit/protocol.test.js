import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { storageDomainRequire } from '../sdk-anchor.mjs';
import { makeRoleRemoteSpec } from '../../remote-spec.js';
import { ownerOf, parseSelectionId } from '../../selection-id.js';

const { z } = storageDomainRequire('zod');
const spec = makeRoleRemoteSpec(z);
const { state, entry, group, source, pair, request, choose } = spec.schemas;
const fixtureDir = new URL('../fixtures/', import.meta.url);
const names = (await readdir(fixtureDir)).filter(name => /^state-.+\.json$/.test(name)).sort();
const fixtures = new Map(await Promise.all(names.map(async name => [name, JSON.parse(await readFile(new URL(name, fixtureDir), 'utf8'))])));
const entriesOf = value => value.groups.flatMap(g => g.entries.map(e => ({ group: g, entry: e })));
const withEntry = (fixture, extra) => {
  const copy = structuredClone(fixture);
  Object.assign(copy.groups[0].entries[0] ?? copy.groups[1].entries[0], extra);
  return copy;
};

test('the state fixtures are the eight states the lanes build against', () => {
  assert.deepEqual(names, ['state-busy.json', 'state-choice-gone.json', 'state-file-broken.json', 'state-ib-down.json',
    'state-key-missing.json', 'state-no-pair.json', 'state-no-roles.json', 'state-roles.json']);
});

test('every state fixture parses with the strict schema', () => {
  for (const [name, fixture] of fixtures) {
    const result = state.safeParse(fixture);
    assert.ok(result.success, `${name}: ${result.error?.message}`);
    assert.deepEqual(result.data, fixture, `${name}: parsing changes nothing`);
  }
});

test('an unknown key is rejected on the state, a source, a group and an entry', () => {
  const roles = fixtures.get('state-roles.json');
  assert.equal(state.safeParse({ ...roles, models: [] }).success, false, 'the old models list is gone');
  assert.equal(state.safeParse({ ...roles, sources: [{ ...roles.sources[0], path: '/x' }] }).success, false);
  assert.equal(state.safeParse({ ...roles, groups: [{ ...roles.groups[0], order: 10 }] }).success, false, 'order is not on the wire');
  assert.equal(state.safeParse(withEntry(roles, { path: '/home/user/model.gguf' })).success, false);
  assert.equal(entry.safeParse({ ...roles.groups[0].entries[0], hint: 'private' }).success, false);
  assert.equal(group.safeParse({ ...roles.groups[0], extra: 1 }).success, false);
  assert.equal(source.safeParse({ id: 'ib', status: 'ok', extra: 1 }).success, false);
});

test('entries and sources reject values outside their enumerations', () => {
  const row = fixtures.get('state-roles.json').groups[0].entries[0];
  for (const bad of [{ kind: 'local' }, { state: 'running' }, { reason: 'gone' }, { slots: [] }, { slots: ['worker'] }, { selectable: 'yes' },
    { context: 0 }, { context: 1.5 }, { speedTps: 0 }, { vision: null }, { label: '' }, { id: 'a\nb' }, { keyRef: '' }])
    assert.equal(entry.safeParse({ ...row, ...bad }).success, false, JSON.stringify(bad));
  assert.equal(source.safeParse({ id: 'ib', status: 'sleeping' }).success, false);
  assert.equal(group.safeParse({ id: 'ib-roles', source: 'ib', tier: 'first', entries: [] }).success, false);
});

test('a future source needs no schema change: its own group, title and hint pass', () => {
  const roles = fixtures.get('state-roles.json');
  const lab = { id: 'lab', source: 'lab', tier: 'candidates', title: 'Lab server', hint: 'Declared elsewhere.',
    entries: [{ id: 'lab:coder-v2', kind: 'endpoint', label: 'Coder v2', slots: ['implementer'], selectable: true }] };
  assert.ok(state.safeParse({ ...roles, sources: [...roles.sources, { id: 'lab', status: 'ok' }], groups: [...roles.groups, lab] }).success);
});

test('the fixtures state their facts the way the host and the client read them', () => {
  for (const [name, fixture] of fixtures) {
    for (const { group: g, entry: e } of entriesOf(fixture)) {
      const id = parseSelectionId(e.id);
      assert.ok(id, `${name}: ${e.id} is a selection id`);
      assert.equal(id.kind, e.kind, `${name}: ${e.id} kind`);
      assert.equal(ownerOf(e.id), g.source, `${name}: ${e.id} is owned by its group's source`);
      assert.ok(fixture.sources.some(s => s.id === g.source), `${name}: group ${g.id} has a source`);
      assert.equal(e.selectable, e.reason === undefined, `${name}: ${e.id} has a reason exactly when it is not selectable`);
      if (e.reason === 'mode-unsupported') assert.ok(e.mode, `${name}: ${e.id} names its mode`);
      if (e.reason === 'missing-key') assert.ok(e.keyRef, `${name}: ${e.id} names its reference`);
      if (e.kind === 'role') assert.ok(e.targetKey, `${name}: ${e.id} names its model`);
    }
    for (const slot of fixture.pair ? Object.values(fixture.pair) : []) if (slot !== null) assert.ok(parseSelectionId(slot), `${name}: saved ${slot}`);
  }
});

test('the fixtures carry nothing the browser must not see', () => {
  for (const [name, fixture] of fixtures) {
    const text = JSON.stringify(fixture);
    for (const forbidden of ['/home/', 'local_path', 'backend_program', 'performance_history', 'Bearer', 'sk-'])
      assert.equal(text.includes(forbidden), false, `${name} contains ${forbidden}`);
  }
});

test('each fixture shows the state it is named for', () => {
  const get = name => fixtures.get(`state-${name}.json`);
  const ids = value => entriesOf(value).map(({ entry: e }) => e.id);
  assert.ok(get('roles').groups[0].entries.length >= 3 && get('roles').groups[0].entries.some(e => e.reason === 'mode-unsupported')
    && get('roles').groups[0].entries.some(e => e.reason === 'target-missing'));
  assert.equal(get('no-roles').groups.find(g => g.id === 'ib-roles').entries.length, 0);
  assert.ok(get('no-roles').groups.find(g => g.id === 'ib-models').entries.length > 0);
  assert.equal(get('ib-down').sources[0].status, 'down');
  assert.deepEqual(get('ib-down').groups.filter(g => g.source === 'ib').map(g => g.entries.length), [0, 0]);
  assert.ok(get('ib-down').groups.find(g => g.id === 'endpoints').entries.length > 0);
  assert.equal(get('busy').busy, true);
  assert.deepEqual([get('no-pair').pair, get('no-pair').managed, get('no-pair').legacy], [null, false, true]);
  assert.ok(ids(get('no-pair')).includes('role:orchestrator') && ids(get('no-pair')).includes('role:implementer'));
  const gone = get('choice-gone');
  assert.equal(gone.pair.implementer, 'role:coder');
  assert.equal(ids(gone).includes('role:coder'), false);
  assert.ok(get('key-missing').groups.find(g => g.id === 'endpoints').entries.every(e => e.reason === 'missing-key'));
  assert.equal(get('key-missing').pair.orchestrator, 'cloud:opus-5-5');
  assert.deepEqual(get('file-broken').sources.map(s => s.status), ['ok', 'error']);
  assert.ok(get('file-broken').groups.find(g => g.id === 'endpoints').entries.length > 0, 'the last good endpoints stay listed');
});

test('the pair, the request and the choice keep the shape of the earlier protocol', () => {
  assert.ok(pair.safeParse({ orchestrator: 'role:planner', implementer: null }).success);
  assert.equal(pair.safeParse({ orchestrator: 'role:planner' }).success, false, 'the Implementer is stated, null for none');
  assert.ok(request.safeParse({}).success && request.safeParse({ sessionId: 's1' }).success);
  assert.equal(request.safeParse({ sessionId: 's1', extra: 1 }).success, false);
  assert.ok(choose.safeParse({ sessionId: 's1', pair: { orchestrator: 'cloud:opus-5-5', implementer: 'role:coder' }, expectedRevision: 3 }).success);
  assert.equal(choose.safeParse({ pair: { orchestrator: 'x', implementer: null }, unexpected: true }).success, false);
  assert.equal(choose.safeParse({ pair: { orchestrator: 'x', implementer: null }, expectedRevision: -1 }).success, false);
});

test('the Typert descriptors keep their ids, service and methods', () => {
  assert.equal(spec.package, 'dsh-hermes-roles');
  assert.deepEqual(spec.descriptors.map(d => [d.id, d.service, d.method]),
    [['dsh-hermes-roles#hermesRoles/get', 'hermesRoles', 'get'], ['dsh-hermes-roles#hermesRoles/set', 'hermesRoles', 'set']]);
  for (const descriptor of spec.descriptors) assert.equal(descriptor.result.create(), state, 'both methods answer with the state');
});
