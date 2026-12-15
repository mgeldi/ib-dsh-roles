// The start-up check of every dsh shape the plugin relies on and no import can verify (design 5.1 row C).
// `index.js` runs `assertHost(ctx)` before it registers anything: one missing shape stops the plugin with
// ONE message that lists all of them, and no route exists afterwards, so no request is answered by a model
// other than the chosen one. `doctor` runs `probeRuntime()`, the part that needs no running dsh.
//
// This module has no static import of dsh: a test or `doctor` can load it without the runtime. The few
// classes it needs are reached through `runtimeRequire` of dsh/sdk.js, the one module that anchors the
// runtime's package tree; sdk.js is loaded only when no `require` is passed in. `AgentModel` is not in the
// barrel because dsh-agent is not linked in the profile (its node_modules has no such entry); it is loaded
// here from the runtime tree, which gives the very class instance the running dsh uses.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

/** dsh versions this plugin was checked against; another version with every shape intact is a warning, not a failure. */
export const TESTED_VERSIONS = Object.freeze(['0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2']);

const isFunction = value => typeof value === 'function';

/** A `require` that sees the runtime's package tree. Resolved at call time so importing this file never needs dsh. */
async function runtimeRequire() {
  return (await import('./sdk.js')).runtimeRequire();
}
/** A runtime package's module namespace, loaded by file URL: the instance dsh itself loaded. */
export async function loadFromRuntime(specifier, require) {
  return import(pathToFileURL((require ?? await runtimeRequire()).resolve(specifier)).href);
}
export async function loadAgentModel() {
  return (await loadFromRuntime('@deepseek-ai/dsh-agent')).AgentModel;
}
export async function runtimeVersion(require) {
  return JSON.parse(await readFile((require ?? await runtimeRequire()).resolve('@deepseek-ai/dsh-agent/package.json'), 'utf8')).version;
}

// ---- the shapes ----------------------------------------------------------------------------------
// id: stable name shown in the failure list and asserted by the tests; need: the sentence a person reads;
// usedBy: the file to open. `test` gets { ctx, load } and returns true when the shape is intact; a throw is a failure.

const service = (ctx, name) => (isFunction(ctx.get) ? ctx.get(name) : undefined) ?? ctx[name];
const onService = (name, member, usedBy) => ({ id: `${name}.${member}`, need: `ctx.${name}.${member} is a function`, usedBy,
  test: ({ ctx }) => isFunction(service(ctx, name)?.[member]) });

// A projection of no event: the check only has to see the registration answer.
const PROBE_PROJECTION = Object.freeze({ key: 'hermes-roles-probe', stateVersion: 0,
  stateSchema: { parse: value => value, safeParse: data => ({ success: true, data }) }, init: () => ({}), apply: state => state });

async function projectionHandle(registry) {
  const handle = await registry.register(PROBE_PROJECTION);
  try { return isFunction(handle?.stateOf) && isFunction(handle.readerFor) && isFunction(handle.dispose); }
  finally { await handle?.dispose?.(); }
}

const RUNTIME_SHAPES = [
  { id: 'agent-model', need: 'AgentModel.prototype.select and .current are functions', usedBy: 'policy.js',
    test: async ({ load }) => { const { prototype } = await load.agentModel(); return isFunction(prototype?.select) && isFunction(prototype.current); } },
  { id: 'projections.register', need: 'sessionProjections.register(definition) is awaitable and answers a handle with stateOf, readerFor and dispose', usedBy: 'host.js',
    test: async ({ ctx, load }) => projectionHandle(ctx ? service(ctx, 'sessionProjections') : await load.projectionRegistry()) },
  { id: 'storage-domain', need: 'DomainFacility.prototype.open is a function', usedBy: 'selection-store.js',
    test: async ({ load }) => isFunction((await load.module('@deepseek-ai/dsh-storage-domain')).DomainFacility?.prototype.open) },
  { id: 'typert', need: 'the Typert registry has a register method', usedBy: 'index.js',
    test: async ({ load }) => isFunction((await load.module('@deepseek-ai/dsh-typert-registry')).default?.prototype.register) },
  { id: 'yaml-zod', need: "js-yaml load() and JSON_SCHEMA, and the storage domain's zod with object, strictObject, record and enum", usedBy: 'dsh/sdk.js',
    test: ({ require }) => { const yaml = require('js-yaml'), { z } = require('zod');
      return isFunction(yaml.load) && yaml.JSON_SCHEMA !== undefined && ['object', 'strictObject', 'record', 'enum', 'string', 'number', 'boolean', 'array'].every(name => isFunction(z[name])); } },
];

const CTX_SHAPES = [
  { id: 'ctx.base', need: 'ctx.on, ctx.effect and ctx.parallel are functions', usedBy: 'index.js',
    test: ({ ctx }) => [ctx.on, ctx.effect, ctx.parallel].every(isFunction) },
  onService('llm', 'registerAdapter', 'sources/ib-source.js'),
  onService('llm', 'resolveModelInfo', 'policy.js'),
  onService('storageDomain', 'open', 'index.js'),
  onService('sessionPersistence', 'stat', 'host.js'),
  onService('sessionQuery', 'readSession', 'host.js'),
  onService('sessionProjections', 'register', 'host.js'),
  onService('agents', 'get', 'host.js'),
  onService('agents', 'list', 'host.js'),
  onService('subagents', 'rootOf', 'host.js'),
  onService('subagents', 'waitForTreeWork', 'policy.js'),
  onService('agentDefaultModel', 'currentSelection', 'host.js'),
  onService('tools', 'getAll', 'policy.js'),
  onService('tools', 'restrict', 'policy.js'),
  onService('tools', 'guard', 'policy.js'),
  onService('systemPrompt', 'section', 'policy.js'),
  onService('systemPrompt', 'getSectionOrder', 'policy.js'),
  onService('credentials', 'resolve', 'sources/ib-source.js'),
  onService('typert', 'register', 'index.js'),
  { id: 'hermesRouting', need: 'ctx.hermesRouting has a router and a registerModelKeys function (the IB routing service)', usedBy: 'sources/ib-source.js',
    test: ({ ctx }) => { const routing = service(ctx, 'hermesRouting'); return routing?.router != null && isFunction(routing.registerModelKeys); } },
  // An agent exists only after a conversation does: when one is live, its fields are checked too.
  { id: 'agent.fields', need: 'a live agent has model.select, model.current, session.header and runMaintenance', usedBy: 'host.js',
    test: ({ ctx }) => { const agent = service(ctx, 'agents')?.list?.()?.[0];
      return agent === undefined || (isFunction(agent.model?.select) && isFunction(agent.model.current) && typeof agent.session?.header === 'object' && isFunction(agent.runMaintenance)); } },
];

/** The ids, needs and files of every shape, for tests and documents. */
export const SHAPES = Object.freeze([...RUNTIME_SHAPES, ...CTX_SHAPES].map(({ id, need, usedBy }) => Object.freeze({ id, need, usedBy })));
export const RUNTIME_SHAPE_IDS = Object.freeze(RUNTIME_SHAPES.map(shape => shape.id));

function loaders(require) {
  const memo = new Map();
  const module = specifier => memo.get(specifier) ?? memo.set(specifier, loadFromRuntime(specifier, require)).get(specifier);
  return { module, agentModel: async () => (await module('@deepseek-ai/dsh-agent')).AgentModel,
    projectionRegistry: async () => { const { Context } = await module('@deepseek-ai/cordis'), ctx = new Context();
      const Registry = (await module('@deepseek-ai/dsh-session-projection')).default;
      if (Registry.inject?.includes('sessionData'))
        await ctx.plugin((await module('@deepseek-ai/dsh-session-data-persisted')).default);
      await ctx.plugin(Registry); return ctx.sessionProjections; } };
}

async function run(shapes, { ctx, require, versionOf, overrides }) {
  const load = { ...loaders(require), ...overrides };
  const failures = [];
  for (const { id, need, usedBy, test } of shapes) {
    let intact = false;
    try { intact = (await test({ ctx, load, require })) === true; } catch { intact = false; }
    if (!intact) failures.push({ id, need, usedBy });
  }
  let version;
  try { version = await versionOf(require); } catch { version = 'unknown'; }
  return { version, tested: TESTED_VERSIONS.includes(version), failures };
}

/**
 * The shapes that need no running dsh (doctor, contract tests).
 * @returns {Promise<{version: string, tested: boolean, failures: {id: string, need: string, usedBy: string}[]}>}
 */
export async function probeRuntime({ require, versionOf = runtimeVersion, load } = {}) {
  return run(RUNTIME_SHAPES, { require: require ?? await runtimeRequire(), versionOf, overrides: load });
}

/**
 * Every shape, against the plugin's own context. Registers and releases one throwaway projection.
 * `load` replaces the runtime loaders (tests only).
 */
export async function probeHost(ctx, { require, versionOf = runtimeVersion, load } = {}) {
  return run([...RUNTIME_SHAPES, ...CTX_SHAPES], { ctx, require: require ?? await runtimeRequire(), versionOf, overrides: load });
}

export function formatFailures({ version, failures }) {
  return [`hermes-roles: not started, dsh ${version} lacks ${failures.length === 1 ? 'a shape' : `${failures.length} shapes`} the plugin needs:`,
    ...failures.map(({ id, need, usedBy }) => `  - ${id}: ${need} (used by ${usedBy})`),
    'No route is registered. Run `node tools/doctor.mjs`, then fix dsh/sdk.js or dsh/probe.js.'].join('\n');
}

/** One error that carries every missing shape. */
export class HostProbeError extends Error {
  constructor(result) {
    super(formatFailures(result));
    this.name = 'HostProbeError'; this.failures = result.failures; this.version = result.version;
  }
}

/** Throws a HostProbeError when any shape is missing; otherwise answers the result (`tested` false is the caller's one warning). */
export async function assertHost(ctx, options) {
  const result = await probeHost(ctx, options);
  if (result.failures.length) throw new HostProbeError(result);
  return result;
}
