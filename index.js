import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { schemastery as z, zod as wireZod, Remote, TypertRemoteService, defineDomain } from './dsh/sdk.js';
import { assertHost, HostProbeError } from './dsh/probe.js';
import { RoleSelectionStore, roleSelectionDomainSpec } from './selection-store.js';
import { IbCatalog, controlSocketPath } from './sources/ib-catalog.js';
import { IB_EFFORTS } from './sources/ib-efforts.js';
import { createIbSource } from './sources/ib-source.js';
import { createEndpointsSource } from './sources/endpoints-source.js';
import { createSourceRegistry } from './sources/registry.js';
import { createRoleHost } from './host.js';
import { makeRoleRemoteSpec } from './remote-spec.js';

export const name = 'hermes-roles';

const ibEffortCacheSpec = defineDomain({
  name: 'hermes_ib_efforts', version: 1, layout: 'single', tables: {},
  global: { schema: wireZod.record(wireZod.string().regex(/^[a-f0-9]{64}$/),
    wireZod.array(wireZod.enum(IB_EFFORTS)).max(IB_EFFORTS.length)), initial: {} },
});
// tools, systemPrompt and credentials are read by the start-up check (dsh/probe.js): without them in this
// list the check could run before those services exist.
export const inject = ['llm', 'storageDomain', 'sessionPersistence', 'sessionQuery', 'sessionProjections',
  'sessions', 'agents', 'subagents', 'sessionController', 'agentDefaultModel', 'hermesRouting', 'typert',
  'tools', 'systemPrompt', 'credentials'];
// Settings (design 3.5). controlSocket, baseURL and endpointsFile only override: without them the socket is
// discovered, the port's address is read from Inference Brain and the file is model-endpoints.yaml in the dsh home.
export const Config = z.object({
  controlSocket: z.string(),
  baseURL: z.string(),
  apiKeyRef: z.string().role('credential-ref').default('HERMESBRAIN_API_KEY'),
  endpointsFile: z.string(),
  compatiblePresets: z.array(z.string().min(1)).default(['standard']),
  // Retired: the rows live in the endpoints file now. Accepted so that an old overlay does not fail validation.
  cloudOrchestrators: z.array(z.any()).default([]),
});

const initializers = [];
export class HermesRoleService extends TypertRemoteService {
  constructor(ctx, host) {
    super(ctx, 'hermesRoles');
    this.host = host;
    for (const initialize of initializers) initialize.call(this);
  }
  get(request, signal) { return this.host.get(request, { signal }); }
  set(request, signal) { return this.host.set(request, { signal }); }
  refresh() { return this.host.refresh(); }
  ensureForAgent(agent, source) { return this.host.ensureForAgent(agent, source); }
  recordFor(agent) { return this.host.recordFor(agent); }
  nativeSelectionFor(agent) { return this.host.nativeSelectionFor(agent); }
  isRoleModeFor(agent) { return this.host.isRoleModeFor(agent); }
  routeFor(key, effort) { return this.host.routeFor(key, effort); }
  compactRouteFor(key) { return this.host.compactRouteFor(key); }
  compactRouteForRoute(provider, model) { return this.host.compactRouteForRoute(provider, model); }
}
for (const method of ['get', 'set']) Remote(HermesRoleService.prototype[method], {
  kind: 'method', name: method, private: false, static: false,
  addInitializer: fn => initializers.push(fn),
});

export function registerRoleProtocol(ctx) {
  const spec = makeRoleRemoteSpec(wireZod);
  return ctx.typert.register({ package: spec.package, face: 'host', schemas: [],
    model: { services: [], events: [], objects: [] }, invocations: spec.descriptors });
}

export function installRoleInitialization(ctx, service) {
  // Native creation is a serial notification. Returning the saved record
  // would terminate delivery before preset policy/permission listeners run.
  return ctx.on('agent/created', async ({ agent, source }) => { await service.ensureForAgent(agent, source ?? 'unknown'); });
}

/** The declaration file: the setting, else model-endpoints.yaml in the dsh home (design 3.3). */
export function endpointsFileOf(ctx, config, env = process.env) {
  if (config.endpointsFile) return resolve(config.endpointsFile);
  const homePath = ctx.get?.('dshHomePath');
  if (typeof homePath === 'function') return homePath('model-endpoints.yaml');
  return join(env.DSH_HOME ?? join(homedir(), '.dsh'), 'model-endpoints.yaml');
}

/** The one line a start leaves, e.g. `hermes-roles: ready (dsh 0.2.2-rc.1; ib ok, 20 models, 0 roles; endpoints 2)`. */
export function startLine({ version, snapshot }) {
  const count = id => snapshot.groups.find(group => group.id === id)?.entries.length ?? 0;
  const source = id => snapshot.sources.find(item => item.id === id) ?? { status: 'absent' };
  const part = (id, label, ok) => {
    const { status, message } = source(id);
    return status === 'ok' ? ok : `${label} ${status}${message ? `: ${message}` : ''}`;
  };
  return `hermes-roles: ready (dsh ${version}; ${part('ib', 'ib', `ib ok, ${count('ib-models')} models, ${count('ib-roles')} roles`)}; `
    + `${part('cloud', 'endpoints', `endpoints ${count('endpoints')}`)})`;
}

/**
 * `io` takes the start line and the warnings to the process output: dsh's logger has no exporter that reaches the
 * journal, and the installer waits there for the line. Tests replace it.
 */
export async function apply(ctx, config, io = console) {
  let probe;
  try { probe = await assertHost(ctx); }
  catch (error) {
    // Not every shape of dsh the plugin relies on is there: one message that lists them, nothing registered, so no
    // request is answered by a model other than the chosen one.
    if (!(error instanceof HostProbeError)) throw error;
    ctx.logger?.error(error.message);
    io.error(error.message);
    return;
  }
  const file = endpointsFileOf(ctx, config);
  const domain = await ctx.storageDomain.open(roleSelectionDomainSpec);
  ctx.effect(() => () => domain.close());
  const ibEfforts = await ctx.storageDomain.open(ibEffortCacheSpec);
  ctx.effect(() => () => ibEfforts.close());
  const effortCache = {
    get: () => ibEfforts.global.get(),
    async set(value) {
      try { await ibEfforts.global.set(value); }
      catch { ctx.logger?.warn('Could not save local model thinking levels.'); }
    },
  };
  const registry = createSourceRegistry();
  ctx.effect(() => () => registry.dispose());
  // Neither a daemon that is down nor a broken endpoints file stops a start: each is a status of its source.
  registry.add(createIbSource(ctx, { catalog: new IbCatalog({ socketPath: controlSocketPath({ configured: config.controlSocket }), effortCache }),
    baseURL: config.baseURL, apiKeyRef: config.apiKeyRef, sharedRouting: ctx.hermesRouting }));
  registry.add(await createEndpointsSource(ctx, { file }));
  const host = await createRoleHost(ctx, { sources: registry, store: new RoleSelectionStore(domain),
    compatiblePresets: config.compatiblePresets });
  const service = new HermesRoleService(ctx, host);
  ctx.effect(() => registerRoleProtocol(ctx));
  installRoleInitialization(ctx, service);
  // The first read registers the routes of the saved selections, before the first request can need one.
  const snapshot = await registry.snapshot({ refresh: true });
  if (config.cloudOrchestrators?.length) {
    const retired = `hermes-roles: the setting cloudOrchestrators is retired and ignored; declare endpoints in ${file}`;
    ctx.logger?.warn(retired); io.warn(retired);
  }
  if (!probe.tested) io.warn(`hermes-roles: dsh ${probe.version} is not among the tested versions; every shape the plugin needs is intact.`);
  const line = startLine({ version: probe.version, snapshot });
  ctx.logger?.info(line); io.log(line);
}
