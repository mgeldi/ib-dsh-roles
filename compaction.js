import { schemastery as z, BasicCompaction, CompactionEngine, ManualCompactionError, delegationDepthOf, scopeChainOf, scopeOf,
  Context } from './dsh/sdk.js';
import { ownRequestHeaderProjection } from './projections.js';

export const name = 'hermes-role-compaction';
export const inject = ['llm', 'tokenMeter', 'sessions', 'agents', 'sessionProjections', 'hermesRoles'];
export const Config = z.object({ legacyCompaction: BasicCompaction.Config.required() });

function boundedConfig(legacy, route, context) {
  const cap = Math.max(1, Math.floor(context / 8));
  const bound = value => Math.min(value ?? cap, cap);
  const budget = source => ({ ...source,
    summarizationProvider: route.provider, summarizationModel: route.model,
    headroomTokens: bound(source.headroomTokens ?? legacy.headroomTokens ?? 65536),
    maxTokens: bound(source.maxTokens ?? legacy.maxTokens ?? legacy.headroomTokens ?? 65536),
    ...(source.retainTokens !== undefined ? { retainTokens: Math.min(source.retainTokens, cap) }
      : { retainRatio: Math.min(source.retainRatio ?? legacy.retainRatio ?? 0.2, 0.2) }),
  });
  return { ...budget(legacy), modelPolicies: (legacy.modelPolicies ?? []).map(budget) };
}

/** Mount at the original native compaction row's isolated service context. */
export async function apply(ctx, config) {
  const composition = scopeOf(ctx);
  if (composition === undefined) throw new Error('Hermes role compaction requires a scoped preset.');
  const ownHeaderHandle = await ctx.sessionProjections.register(ownRequestHeaderProjection);
  const states = new Map(); let closing = false, dispatcher;
  const belongs = agent => scopeChainOf(scopeOf(agent.ctx)).includes(composition);
  const settingsFor = async agent => {
    const child = delegationDepthOf(agent) > 0 || agent.session.header.origin === 'subagent';
    const record = child ? undefined : ctx.hermesRoles.recordFor(agent);
    const active = ctx.hermesRoles.isRoleModeFor?.(agent) ?? true;
    let route;
    if (child) {
      const ownHeader = ownHeaderHandle.stateOf(agent.session)?.ownHeaderConfig;
      const current = ownHeader ?? agent.options;
      route = ctx.hermesRoles.compactRouteForRoute(current.provider, current.model);
    } else if (record !== undefined && active) route = ctx.hermesRoles.compactRouteFor(record.pair.orchestrator);
    if (route === undefined) return structuredClone(config.legacyCompaction);
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model);
    const context = info.context?.contextWindow;
    if (!Number.isSafeInteger(context) || context < 1) throw new Error('The selected Hermes compaction model has no valid context capacity.');
    return boundedConfig(structuredClone(config.legacyCompaction), route, context);
  };

  class PrivateBasicCompaction extends BasicCompaction {
    instanceId = Symbol('native-agent-compactor');
    async compactIfNeeded(agent, trigger, signal) {
      // Native automatic handlers remain scoped to this private agent engine.
      // They refresh captured role settings before the native pressure method,
      // so initialization order cannot summarize on the legacy route by error.
      const current = await dispatcher.engineFor(agent);
      return current.instanceId === this.instanceId ? super.compactIfNeeded(agent, trigger, signal) : current.compactIfNeeded(agent, trigger, signal);
    }
  }

  const remove = async agent => {
    const state = states.get(agent); if (!state) return;
    state.closed = true; states.delete(agent); await state.tail;
    await state.fiber?.dispose(); state.fiber = undefined; state.engine = undefined;
  };
  class Dispatcher extends CompactionEngine {
    instanceId = Symbol('hermes-compaction-dispatcher');
    constructor(context) { super(context); }
    engineFor(agent) {
      if (closing) return Promise.reject(new Error('Hermes role compaction is disposed.'));
      if (!agent || ctx.agents.get(agent.id) !== agent) return Promise.reject(new Error('Compaction requires the exact live agent.'));
      let state = states.get(agent);
      if (!state) { state = { tail: Promise.resolve(), closed: false }; states.set(agent, state); }
      const run = state.tail.then(async () => {
        if (state.closed || closing) throw new Error('Hermes role compaction is disposed.');
        const native = await settingsFor(agent), signature = JSON.stringify(native);
        if (state.signature === signature && state.engine) return state.engine;
        await state.fiber?.dispose(); state.fiber = undefined; state.engine = undefined;
        if (state.closed || closing) throw new Error('Hermes role compaction is disposed.');
        let realm = agent.ctx.isolate('compaction');
        // Agent event scopes do not inherit preset service realms. Join the
        // original compaction group's dependency realms explicitly using
        // Cordis's public isolation labels; keep only the engine private.
        for (const service of BasicCompaction.inject)
          realm = realm.isolate(service, ctx[Context.isolate][service]);
        const fiber = await realm.plugin(PrivateBasicCompaction, native);
        await fiber.await();
        if (state.closed || closing) { await fiber.dispose(); throw new Error('Hermes role compaction is disposed.'); }
        const engine = realm.get('compaction');
        if (!engine) { await fiber.dispose(); throw new Error('The native scoped compaction engine did not activate.'); }
        state.fiber = fiber; state.engine = engine; state.signature = signature;
        return engine;
      });
      state.tail = run.catch(() => {}); return run;
    }
    async compactIfNeeded(agent, trigger, signal) { return (await this.engineFor(agent)).compactIfNeeded(agent, trigger, signal); }
    async compactRegion(start, end, agent, signal) { return (await this.engineFor(agent)).compactRegion(start, end, agent, signal); }
    compactNow(agent, signal, sourceCommandId) {
      signal.throwIfAborted();
      try {
        // Reserve the real native agent synchronously, before metadata lookup.
        // The documented ManualCompactAgentContext facade reuses that already
        // owned maintenance task, so native Basic keeps all marker/flush logic.
        return agent.runMaintenance(async ownedSignal => {
          const combined = AbortSignal.any([ownedSignal, signal]);
          combined.throwIfAborted();
          const engine = await this.engineFor(agent);
          const maintenance = { session: agent.session, options: agent.options,
            runMaintenance: task => task(ownedSignal) };
          return engine.compactNow(maintenance, combined, sourceCommandId);
        });
      } catch (cause) {
        throw new ManualCompactionError('busy', 'manual compaction requires an idle agent with no waking queued work', { cause });
      }
    }
  }
  dispatcher = new Dispatcher(ctx);
  const install = async agent => {
    if (closing || !belongs(agent)) return;
    try { await dispatcher.engineFor(agent); }
    catch (error) { ctx.logger.warn('Hermes compaction is unavailable for this agent: ' + String(error)); }
  };
  ctx.on('agent/created', ({ agent }) => install(agent));
  ctx.on('agent/disposed', ({ agent }) => remove(agent));
  ctx.on('hermes-roles/changed', sessionId => Promise.all([...ctx.agents.list()].filter(agent => belongs(agent) && agent.id === sessionId && agent.status === 'idle').map(install)));
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection') return;
    const agent = ctx.agents.get(session.id);
    if (agent && belongs(agent) && agent.status === 'idle') return install(agent);
  });
  ctx.effect(() => async () => { closing = true; await Promise.all([...states.keys()].map(remove)); });
  for (const agent of ctx.agents.list()) await install(agent);
}
