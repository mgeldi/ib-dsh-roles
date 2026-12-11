import { runtimeVersion } from '../../dsh/probe.js';
// The plugin's start (index.js): settings of design 3.5, the host check first, the two sources, the start line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import { HermesRouter } from '../../runtime/router.js';
import { HermesControl } from '../../runtime/control.js';
import { createRouteKeyRegistry } from '../../runtime/route-registry.js';
import { roleSelectionDomainSpec } from '../../selection-store.js';
import * as plugin from '../../index.js';
import { fixture as nativeFixture } from '../strata-models/native-fixture.mjs';

const MIGRATED = new URL('../fixtures/endpoints-migrated.yaml', import.meta.url);
const SOCKET = '/nonexistent/inference-brain/control.sock';

/** What the plugin finds around it in dsh, as fakes of the services the native fixture does not have. */
async function world(t, { omit = [], open } = {}) {
  const f = await nativeFixture({ includeSubagent: false, pin: false, parentProgram: () => [] });
  const dir = await mkdtemp(join(tmpdir(), 'hermes-roles-index-'));
  t.after(async () => { await f.dispose(); await rm(dir, { recursive: true, force: true }); });
  const calls = { open: 0, typert: 0 };
  let value = structuredClone(roleSelectionDomainSpec.global.initial);
  const services = {
    storageDomain: class extends Service { constructor(ctx) { super(ctx, 'storageDomain'); }
      async open() { calls.open++; await open?.(); return { global: { get: () => value, set: async next => { value = next; } }, close() {} }; } },
    typert: class extends Service { constructor(ctx) { super(ctx, 'typert'); } register() { calls.typert++; return () => {}; } },
    credentials: class extends Service { constructor(ctx) { super(ctx, 'credentials'); } async resolve() { return undefined; } },
    hermesRouting: class extends Service {
      constructor(ctx) {
        super(ctx, 'hermesRouting');
        const keys = createRouteKeyRegistry(() => new Map());
        this.router = new HermesRouter({ modelKeys: new Map(), control: new HermesControl({ socketPath: SOCKET }), pollIntervalMs: 10 });
        this.registerModelKeys = next => { const remove = keys.register(next); const handle = () => remove(); handle.replace = entries => remove.replace(entries); return handle; };
      } },
  };
  for (const [name, Fake] of Object.entries(services)) if (!omit.includes(name)) await f.ctx.plugin(Fake);
  const lines = { log: [], warn: [], error: [] };
  const io = { log: line => lines.log.push(line), warn: line => lines.warn.push(line), error: line => lines.error.push(line) };
  const endpointsFile = join(dir, 'model-endpoints.yaml');
  return { f, ctx: f.ctx, dir, calls, lines, io, endpointsFile, withEndpoints: () => copyFile(MIGRATED, endpointsFile) };
}
const config = (overrides = {}) => plugin.Config({ controlSocket: SOCKET, ...overrides });

test('the settings: three overrides without defaults, the credential reference, and the retired rows still accepted', () => {
  const empty = plugin.Config({});
  assert.deepEqual({ ...empty }, { apiKeyRef: 'HERMESBRAIN_API_KEY', cloudOrchestrators: [], compatiblePresets: ['standard'] },
    'no controlSocket, baseURL or endpointsFile default: a default would override what Inference Brain reports');
  const old = plugin.Config({ controlSocket: '/run/user/1000/inference-brain/control.sock', baseURL: 'http://127.0.0.1:8081/v1',
    endpointsFile: '/tmp/e.yaml', cloudOrchestrators: [{ id: 'opus-5-5', label: 'Opus', provider: 'anthropic', model: 'claude-opus-5-5', reasoningEffort: 'xhigh', apiKeyRef: 'ANTHROPIC_API_KEY' }] });
  assert.equal(old.cloudOrchestrators.length, 1, 'an overlay of the earlier version does not fail validation');
  assert.deepEqual(plugin.inject.slice(-3), ['tools', 'systemPrompt', 'credentials'], 'the services the host check reads exist before it runs');
});

test('the declaration file: the setting, else the dsh home the runtime reports, else DSH_HOME, else ~/.dsh', () => {
  const none = { get: () => undefined };
  assert.equal(plugin.endpointsFileOf(none, { endpointsFile: '/srv/dsh/e.yaml' }, {}), '/srv/dsh/e.yaml');
  assert.equal(plugin.endpointsFileOf({ get: name => name === 'dshHomePath' ? (...parts) => ['/home/user/.dsh-fixture', ...parts].join('/') : undefined }, {}, { DSH_HOME: '/ignored' }),
    '/home/user/.dsh-fixture/model-endpoints.yaml');
  assert.equal(plugin.endpointsFileOf(none, {}, { DSH_HOME: '/env/dsh' }), '/env/dsh/model-endpoints.yaml');
  assert.match(plugin.endpointsFileOf(none, {}, {}), /\/\.dsh\/model-endpoints\.yaml$/);
});

test('the start line names the version, what Inference Brain gave and how many endpoints; a source that fails says so', () => {
  const group = (id, count) => ({ id, entries: Array.from({ length: count }, (_x, index) => ({ id: String(index) })) });
  const snapshot = { sources: [{ id: 'ib', status: 'ok' }, { id: 'cloud', status: 'ok' }], groups: [group('ib-roles', 0), group('endpoints', 2), group('ib-models', 20)] };
  assert.equal(plugin.startLine({ version: '0.2.2-rc.5', snapshot }), 'hermes-roles: ready (dsh 0.2.2-rc.5; ib ok, 20 models, 0 roles; endpoints 2)');
  const failing = { ...snapshot, sources: [{ id: 'ib', status: 'down', message: 'Inference Brain antwortet nicht.' }, { id: 'cloud', status: 'error', message: 'model-endpoints.yaml enthält einen Fehler.' }] };
  assert.equal(plugin.startLine({ version: '0.2.2-rc.5', snapshot: failing }),
    'hermes-roles: ready (dsh 0.2.2-rc.5; ib down: Inference Brain antwortet nicht.; endpoints error: model-endpoints.yaml enthält einen Fehler.)');
  assert.match(plugin.startLine({ version: 'x', snapshot: { sources: [], groups: [] } }), /ib absent; endpoints absent/);
});

test('apply starts with Inference Brain down and the migrated file: both sources report, nothing is thrown, one line ready', async t => {
  const w = await world(t); await w.withEndpoints();
  const before = w.ctx.llm.listProviders().length;
  await plugin.apply(w.ctx, config({ endpointsFile: w.endpointsFile }), w.io);
  assert.deepEqual(w.lines.log, [`hermes-roles: ready (dsh ${await runtimeVersion()}; ib down: Inference Brain antwortet nicht.; endpoints 2)`]);
  assert.deepEqual([w.lines.warn, w.lines.error], [[], []]);
  assert.equal(w.ctx.llm.listProviders().length - before, 4, 'a main and a compact route for each of the two declared endpoints');
  const state = await w.ctx.hermesRoles.get({});
  assert.deepEqual(state.sources.map(source => [source.id, source.status]), [['ib', 'down'], ['cloud', 'ok']]);
  assert.deepEqual(state.groups.find(group => group.id === 'endpoints').entries.map(entry => entry.id), ['cloud:opus-5-5', 'cloud:sonnet-5-5']);
  assert.equal(w.calls.typert, 1, 'the protocol is registered once');
  assert.equal(typeof w.ctx.hermesRoles.refresh, 'function');
  assert.deepEqual(w.ctx.hermesRoles.routeFor('cloud:opus-5-5').model, 'hermes-brain');
  assert.throws(() => w.ctx.hermesRoles.routeFor('role:planner'), error => error.code === 'HERMES_CATALOG_KEY', 'a role of the daemon that is down is refused, nothing substituted');
});

test('apply without a declaration file starts with no endpoints, and a broken file is a status, not a failed start', async t => {
  const w = await world(t);
  await plugin.apply(w.ctx, config({ endpointsFile: w.endpointsFile }), w.io);
  assert.match(w.lines.log[0], /; endpoints 0\)$/);
  const broken = await world(t);
  await writeFile(broken.endpointsFile, 'version: 1\nendpoints:\n  - id: Bad Id\n');
  await plugin.apply(broken.ctx, config({ endpointsFile: broken.endpointsFile }), broken.io);
  assert.match(broken.lines.log[0], /; endpoints error: model-endpoints\.yaml enthält einen Fehler/);
  assert.equal((await broken.ctx.hermesRoles.get({})).sources[1].status, 'error');
});

test('the retired cloudOrchestrators setting is ignored with one warning that names the file', async t => {
  const w = await world(t); await w.withEndpoints();
  const rows = [{ id: 'opus-5-5', label: 'Opus', provider: 'anthropic', model: 'claude-opus-5-5', apiKeyRef: 'ANTHROPIC_API_KEY' }];
  const before = w.ctx.llm.listProviders().length;
  await plugin.apply(w.ctx, config({ endpointsFile: w.endpointsFile, cloudOrchestrators: rows }), w.io);
  assert.deepEqual(w.lines.warn, [`hermes-roles: the setting cloudOrchestrators is retired and ignored; declare endpoints in ${w.endpointsFile}`]);
  assert.equal(w.ctx.llm.listProviders().length - before, 4, 'the file decides: two endpoints, not the row of the setting');
});

test('with a shape of dsh missing the plugin stops with one message that lists it, and registers nothing', async t => {
  const w = await world(t, { omit: ['credentials'] });
  await w.withEndpoints();
  const before = w.ctx.llm.listProviders().length;
  await plugin.apply(w.ctx, config({ endpointsFile: w.endpointsFile }), w.io);
  assert.equal(w.lines.error.length, 1); assert.deepEqual(w.lines.log, []);
  assert.match(w.lines.error[0], /^hermes-roles: not started, dsh \S+ lacks a shape the plugin needs:/);
  assert.match(w.lines.error[0], /credentials\.resolve/);
  assert.equal(w.ctx.llm.listProviders().length, before, 'no route');
  assert.equal(w.ctx.get('hermesRoles'), undefined, 'no service');
  assert.deepEqual([w.calls.open, w.calls.typert], [0, 0], 'no storage domain opened, no protocol registered');
});

test('an error that is not the host check is not swallowed', async t => {
  const w = await world(t, { open: async () => { throw new Error('storage domain is broken'); } });
  await assert.rejects(plugin.apply(w.ctx, config({ endpointsFile: w.endpointsFile }), w.io), /storage domain is broken/);
  assert.deepEqual(w.lines.log, [], 'no ready line for a start that failed');
});

test('the policy and the compaction ask a service that has the refresh', async t => {
  const w = await world(t);
  await plugin.apply(w.ctx, config({ endpointsFile: w.endpointsFile }), w.io);
  await w.ctx.hermesRoles.refresh();
  for (const method of ['get', 'set', 'refresh', 'ensureForAgent', 'recordFor', 'nativeSelectionFor', 'isRoleModeFor', 'routeFor', 'compactRouteFor', 'compactRouteForRoute'])
    assert.equal(typeof w.ctx.hermesRoles[method], 'function', method);
});
