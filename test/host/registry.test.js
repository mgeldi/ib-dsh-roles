import test from 'node:test';
import assert from 'node:assert/strict';
import { storageDomainRequire } from '../sdk-anchor.mjs';
import { makeRoleRemoteSpec } from '../../remote-spec.js';
import { createSourceRegistry } from '../../sources/registry.js';

const { state: stateSchema } = makeRoleRemoteSpec(storageDomainRequire('zod').z).schemas;
const entry = (id, extra = {}) => ({ id, kind: id.includes(':') && !id.startsWith('role:') ? 'endpoint' : 'model', label: id, slots: ['orchestrator'], selectable: true, ...extra });
const route = (provider, model = 'm') => Object.freeze({ provider, model });

/** A source with scripted answers; `owned` decides owns(), `providers` the compact routes it knows. */
function fake(id, { groups = [], status = 'ok', message, note, owned = value => value.startsWith(id + ':'), providers = {}, snapshot } = {}) {
  const calls = [];
  return Object.assign({
    id, calls, disposed: 0,
    owns: value => owned(value),
    snapshot: snapshot ?? (async options => { calls.push(options); return { status, ...(message ? { message } : {}), ...(note ? { note } : {}), groups }; }),
    routeFor: value => route(`${id}-${value}`),
    compactRouteFor: value => route(`${id}-${value}-compact`),
    compactRouteForRoute: provider => providers[provider],
    dispose() { this.disposed++; },
  });
}

test('add returns the source, checks it and refuses a second source with the same id', () => {
  const registry = createSourceRegistry(), cloud = fake('cloud');
  assert.equal(registry.add(cloud), cloud);
  assert.throws(() => registry.add(fake('cloud')), /already registered/);
  assert.throws(() => registry.add({ id: 'x' }), TypeError);
  assert.throws(() => registry.add(fake('Role')), /id must be a source id/);
});

test('snapshot: sources in registration order, groups by tier before order, the wire form of a group', async () => {
  const registry = createSourceRegistry();
  const ib = fake('ib', { note: 'Geladen: A', groups: [
    { id: 'ib-models', tier: 'all', order: 100, entries: [entry('m1')] },
    { id: 'ib-roles', tier: 'candidates', order: 10, entries: [entry('role:r1', { kind: 'role' })] }] });
  const cloud = fake('cloud', { groups: [{ id: 'endpoints', tier: 'candidates', order: 20, title: 'Eigene', hint: 'Datei', entries: [entry('cloud:a')] }] });
  const lab = fake('lab', { groups: [{ id: 'lab-all', tier: 'all', order: 5, entries: [entry('lab:x')] }] });
  for (const source of [cloud, lab, ib]) registry.add(source);
  const snapshot = await registry.snapshot({ refresh: true });
  assert.deepEqual(snapshot.sources, [{ id: 'cloud', status: 'ok' }, { id: 'lab', status: 'ok' }, { id: 'ib', status: 'ok', note: 'Geladen: A' }]);
  assert.deepEqual(snapshot.groups.map(group => group.id), ['ib-roles', 'endpoints', 'lab-all', 'ib-models']);
  assert.deepEqual(snapshot.groups[1], { id: 'endpoints', tier: 'candidates', title: 'Eigene', hint: 'Datei', entries: [entry('cloud:a')], source: 'cloud' }, 'source added, order gone');
  assert.deepEqual([...snapshot.entries.keys()], ['role:r1', 'cloud:a', 'lab:x', 'm1']);
  assert.equal(snapshot.entries.get('cloud:a'), snapshot.groups[1].entries[0]);
  assert.deepEqual(cloud.calls, [{ refresh: true }], 'the options reach every source');
});

test('groups of equal tier and order keep the registration order', async () => {
  const registry = createSourceRegistry();
  for (const id of ['one', 'two', 'three']) registry.add(fake(id, { groups: [{ id: id + '-g', tier: 'candidates', order: 20, entries: [] }] }));
  assert.deepEqual((await registry.snapshot()).groups.map(group => group.source), ['one', 'two', 'three']);
});

test('the snapshot is a valid wire state when the pair fields are added', async () => {
  const registry = createSourceRegistry();
  registry.add(fake('ib', { status: 'down', message: 'Inference Brain antwortet nicht.', groups: [{ id: 'ib-roles', tier: 'candidates', order: 10, entries: [] }] }));
  registry.add(fake('cloud', { groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: [entry('cloud:a')] }] }));
  const { sources, groups } = await registry.snapshot();
  const wire = { managed: true, legacy: false, pair: null, defaults: null, revision: 0, busy: false, sources, groups };
  assert.equal(stateSchema.safeParse(wire).success, true);
  assert.deepEqual(sources[0], { id: 'ib', status: 'down', message: 'Inference Brain antwortet nicht.' });
});

test('a source that is down does not hide the others', async () => {
  const registry = createSourceRegistry();
  registry.add(fake('ib', { status: 'down', message: 'x', groups: [{ id: 'ib-roles', tier: 'candidates', order: 10, entries: [] }] }));
  registry.add(fake('cloud', { groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: [entry('cloud:a')] }] }));
  const snapshot = await registry.snapshot();
  assert.deepEqual(snapshot.sources.map(source => source.status), ['down', 'ok']);
  assert.deepEqual([...snapshot.entries.keys()], ['cloud:a']);
});

test('a source that throws is reported as an error; an abort rejects', async () => {
  const registry = createSourceRegistry();
  registry.add(fake('bad', { snapshot: async () => { throw new Error('boom /home/user/secret'); } }));
  registry.add(fake('good', { groups: [{ id: 'g', tier: 'candidates', order: 1, entries: [entry('good:a')] }] }));
  const snapshot = await registry.snapshot();
  assert.deepEqual(snapshot.sources[0], { id: 'bad', status: 'error', message: 'Die Quelle „bad“ konnte nicht gelesen werden.' });
  assert.equal(snapshot.sources[1].status, 'ok'); assert.equal(snapshot.entries.size, 1);
  assert.ok(!JSON.stringify(snapshot.sources).includes('secret'), 'the cause stays out of the state');
  const controller = new AbortController(); controller.abort();
  const aborting = createSourceRegistry();
  aborting.add(fake('slow', { snapshot: async ({ signal }) => { signal.throwIfAborted(); } }));
  await assert.rejects(aborting.snapshot({ signal: controller.signal }));
});

test('sources are asked in parallel', async () => {
  const registry = createSourceRegistry();
  let release; const gate = new Promise(resolve => { release = resolve; });
  const started = [];
  for (const id of ['a', 'b']) registry.add(fake(id, { snapshot: async () => { started.push(id); await gate; return { status: 'ok', groups: [] }; } }));
  const pending = registry.snapshot();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b'], 'the second started before the first answered');
  release(); await pending;
});

test('the first entry of an id wins and a repeated id is not listed twice', async () => {
  const registry = createSourceRegistry();
  registry.add(fake('one', { groups: [{ id: 'g1', tier: 'candidates', order: 1, entries: [entry('x:1', { label: 'first' })] }] }));
  registry.add(fake('two', { groups: [{ id: 'g2', tier: 'candidates', order: 2, entries: [entry('x:1', { label: 'second' })] }] }));
  assert.equal((await registry.snapshot()).entries.get('x:1').label, 'first');
});

test('routeFor and compactRouteFor go to the source that owns the id', () => {
  const registry = createSourceRegistry();
  registry.add(fake('ib', { owned: id => id.startsWith('role:') || !id.includes(':') }));
  const cloud = fake('cloud');
  const asked = [];
  const ownRouteFor = cloud.routeFor;
  cloud.routeFor = (value, effort) => { asked.push([value, effort]); return ownRouteFor.call(cloud, value, effort); };
  registry.add(cloud);
  assert.deepEqual(registry.routeFor('role:planner'), route('ib-role:planner'));
  assert.deepEqual(registry.routeFor('some-key'), route('ib-some-key'));
  assert.deepEqual(registry.routeFor('cloud:opus'), route('cloud-cloud:opus'));
  assert.deepEqual(registry.routeFor('cloud:opus', 'high'), route('cloud-cloud:opus'));
  assert.deepEqual(asked, [['cloud:opus', undefined], ['cloud:opus', 'high']], 'the effort argument reaches the owning source unchanged');
  assert.deepEqual(registry.compactRouteFor('cloud:opus'), route('cloud-cloud:opus-compact'));
});

test('an id no source owns is the catalog-key error', () => {
  const registry = createSourceRegistry();
  registry.add(fake('cloud'));
  for (const call of [() => registry.routeFor('lab:x'), () => registry.compactRouteFor('lab:x'), () => createSourceRegistry().routeFor('anything')])
    assert.throws(call, error => error.name === 'LlmError' && error.code === 'HERMES_CATALOG_KEY' && /absent from the current catalog/.test(error.message));
});

test('compactRouteForRoute: the first source that knows the provider answers', () => {
  const registry = createSourceRegistry();
  const mine = route('hermesbrain-role-aa-compact'), theirs = route('hermesbrain-role-cloud-bb-compact');
  registry.add(fake('ib', { providers: { 'hermesbrain-role-aa': mine } }));
  registry.add(fake('cloud', { providers: { 'hermesbrain-role-cloud-bb': theirs } }));
  assert.equal(registry.compactRouteForRoute('hermesbrain-role-aa', 'hermes-brain'), mine);
  assert.equal(registry.compactRouteForRoute('hermesbrain-role-cloud-bb', 'hermes-brain'), theirs, 'a provider of the second source is not refused by the first');
});

test('compactRouteForRoute: a native provider is undefined, an unclaimed provider of ours is refused', () => {
  const registry = createSourceRegistry();
  registry.add(fake('ib'));
  assert.equal(registry.compactRouteForRoute('anthropic', 'claude-opus-5-5'), undefined);
  assert.equal(registry.compactRouteForRoute(undefined, undefined), undefined);
  assert.throws(() => registry.compactRouteForRoute('hermesbrain-role-deadbeef', 'hermes-brain'), error => error.code === 'HERMES_CATALOG_KEY');
  assert.throws(() => registry.compactRouteForRoute('hermesbrain-role-cloud-deadbeef-compact', 'hermes-brain'), error => error.code === 'HERMES_CATALOG_KEY');
});

test('a source that refuses a provider it knows keeps its own error', () => {
  const registry = createSourceRegistry();
  const refusing = fake('ib'); refusing.compactRouteForRoute = () => { throw new Error('wrong model id'); };
  registry.add(refusing);
  assert.throws(() => registry.compactRouteForRoute('hermesbrain-role-aa', 'other'), /wrong model id/);
});

test('dispose disposes every source, even after one fails, and empties the registry', () => {
  const registry = createSourceRegistry();
  const bad = fake('bad'); bad.dispose = () => { throw new Error('stuck'); };
  const good = fake('good');
  registry.add(bad); registry.add(good);
  assert.throws(() => registry.dispose(), error => error instanceof AggregateError && error.errors.length === 1 && /stuck/.test(error.errors[0].message));
  assert.equal(good.disposed, 1);
  assert.throws(() => registry.routeFor('good:x'), error => error.code === 'HERMES_CATALOG_KEY', 'emptied');
  assert.doesNotThrow(() => registry.dispose());
});
