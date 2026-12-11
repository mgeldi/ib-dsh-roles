import { schemastery as z, scopeChainOf, scopeOf, delegationDepthOf, SubagentTool, LlmError } from './dsh/sdk.js';

export const name = 'hermes-role-policy';
export const inject = ['agents', 'tools', 'subagents', 'systemPrompt', 'sessionProjections', 'llm', 'hermesRoles'];
export const Config = z.object({
  legacyDelegation: z.union([SubagentTool.Config, z.const(null)]).default(null),
  defaultDelegation: SubagentTool.Config.default(undefined),
  delegationTools: z.array(z.string().min(1)).default(['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'workflow', 'ralph']),
});
const CONTROL_TOOLS = new Set(['send_message', 'interrupt_agent', 'wait_agent', 'list_agents', 'list_subagent_models']);
const COMBINED = 'You are responsible for both planning and implementation in this conversation. Complete coding and verification directly with the available tools. This conversation has no separate Implementer; delegation, workflows, and child controls are disabled. Follow AGENTS.md, preserve other contributors’ changes, and report concrete verification and uncertainty.';
const ORCHESTRATOR = 'You are the Orchestrator: plan, delegate bounded implementation work to the selected Implementer, review its changes and evidence, and decide. Give the child the relevant paths, ownership, requirements and checks. Native delegation returns a child name and the runtime delivers completion. Delegation is serial; wait for completion before another child or your next model request. Follow AGENTS.md and preserve existing changes. Review the material result before claiming completion.';
const NOT_READY = 'Die Auswahl war für diese Nachricht noch nicht bereit: Inference Brain wurde erst jetzt gelesen. Es antwortet kein anderes Modell; die nächste Nachricht nutzt die Auswahl.';
export const DEFAULT_DELEGATION = Object.freeze({ provider: 'spawn', toolName: 'subagent',
  modelSelection: false, modelDiscovery: false, maxDepth: 1, agentPreset: 'hermes-roles-implementer' });

function ordinaryRoot(agent) {
  return delegationDepthOf(agent) === 0 && agent.session.header.origin !== 'subagent'
    && (agent.session.header.parentSession === undefined || agent.session.header.isSeeded === true);
}

/** Per-agent native registrations preserve accepted child descriptors and legacy sessions. */
export async function apply(ctx, config) {
  const composition = scopeOf(ctx);
  if (composition === undefined) throw new Error('hermes-role-policy requires a scoped agent preset.');
  const states = new Map(); let closing = false;
  const primary = config.legacyDelegation?.toolName ?? config.defaultDelegation?.toolName ?? 'subagent';
  const delegationNames = new Set([primary, ...(config.delegationTools ?? [])]);
  const isDelegation = name => delegationNames.has(name) || /^subagent(?:_|$)/u.test(name);
  const blocked = (state, name) => state.record !== undefined &&
    (state.record.pair.implementer === null ? isDelegation(name) || CONTROL_TOOLS.has(name)
      : isDelegation(name) && (state.routeError !== undefined || name !== primary) || name === 'list_subagent_models');

  const restrict = state => {
    if (state.closed) return;
    const tools = state.agent.ctx.tools;
    // Alpha accepts prospective denies. Keep names already hidden by our
    // restriction when collecting newly registered delegation variants.
    const names = new Set([...delegationNames, ...CONTROL_TOOLS, ...(state.denied ?? [])]);
    for (const tool of tools.getAll(state.agent)) names.add(tool.name);
    const deny = [...names].filter(name => blocked(state, name)).sort();
    const stamp = JSON.stringify(deny);
    if (stamp === state.restrictionStamp) return;
    state.restrictionStamp = stamp;
    state.denied = deny;
    state.restriction?.(); state.restriction = undefined;
    if (deny.length) state.restriction = tools.restrict({ deny });
  };
  const warning = error => { ctx.logger.warn('Hermes role policy could not refresh an agent: ' + String(error)); };
  const reconcile = (state, { initialize = false } = {}) => {
    const operation = state.tail.then(async () => {
      if (state.closed) return;
      if (!initialize && state.agent.status !== 'idle') return;
      if (!initialize) await ctx.subagents.waitForTreeWork(state.agent);
      if (state.closed || !initialize && state.agent.status !== 'idle') return;
      const saved = ctx.hermesRoles.recordFor(state.agent);
      const active = ctx.hermesRoles.isRoleModeFor?.(state.agent) ?? true;
      const record = active ? saved : undefined;
      const nativeIntent = saved !== undefined ? ctx.hermesRoles.nativeSelectionFor?.(state.agent) : undefined;
      const nativeChoice = !active ? nativeIntent : undefined;
      const signature = saved === undefined ? 'legacy' : JSON.stringify([active, saved.revision, saved.pair, nativeChoice]);
      let route, worker, routeError;
      try {
        route = record === undefined ? nativeChoice : ctx.hermesRoles.routeFor(record.pair.orchestrator, record.pair.efforts?.orchestrator);
        worker = record?.pair.implementer == null ? undefined : ctx.hermesRoles.routeFor(record.pair.implementer, record.pair.efforts?.implementer);
      } catch (error) { routeError = error; }
      const intentMatches = route !== undefined && nativeIntent?.provider === route.provider && nativeIntent?.model === route.model
        && nativeIntent?.reasoningEffort === route.reasoningEffort;
      if (signature === state.signature && state.routeError === undefined && routeError === undefined
        && (record === undefined || nativeIntent === undefined || intentMatches)) { restrict(state); return; }
      if (routeError === undefined && record !== undefined && route !== undefined) {
        if (nativeIntent === undefined || !intentMatches) state.agent.model.select(route);
      }
      // Validate both exact routes before changing a working tool definition.
      if (state.toolFiber) { await state.toolFiber.dispose(); state.toolFiber = undefined; }
      if (state.closed) return;
      state.record = record; state.route = route; state.routeError = routeError; state.signature = signature;
      restrict(state);
      if (routeError === undefined && (record === undefined && config.legacyDelegation !== null || worker !== undefined)) {
        const native = structuredClone(config.legacyDelegation ?? config.defaultDelegation ?? DEFAULT_DELEGATION);
        if (worker !== undefined) {
          native.provider = 'spawn';
          native.modelSelection = false;
          native.modelDiscovery = false;
          native.maxDepth = 1;
          native.agentPreset = 'hermes-roles-implementer';
          delete native.allowedAgentPresets;
          // Route-owned effort is resolved by the selected adapter. Keep the
          // configured child preset and other native options.
          const { reasoningEffort: _oldEffort, ...controls } = native.agentOptions ?? {};
          native.agentOptions = { ...controls, ...worker };
          const info = await ctx.llm.resolveModelInfo(worker.provider, worker.model);
          const cap = info.defaultMaxTokens ?? (info.context?.contextWindow === undefined ? undefined
            : Math.max(1, Math.floor(info.context.contextWindow / 4)));
          // Native children inherit their parent's explicit output reservation.
          // Capture the worker's own budget instead of inheriting a 1M head's.
          // The cap is the one of the window this tool was built for (RUNTIME.md, "Children and a re-pointed role").
          if (cap !== undefined) native.agentOptions.maxTokens = Math.min(controls.maxTokens ?? cap, cap);

        }
        const fiber = await state.agent.ctx.plugin(SubagentTool, native);
        await fiber.await();
        if (state.closed) await fiber.dispose(); else state.toolFiber = fiber;
      }
    });
    state.tail = operation.catch(() => {}); return operation;
  };
  const remove = async agent => {
    const state = states.get(agent); if (!state) return;
    state.closed = true; states.delete(agent);
    for (const dispose of state.disposers.reverse()) dispose();
    state.restriction?.(); state.restriction = undefined;
    await state.tail;
    await state.toolFiber?.dispose(); state.toolFiber = undefined;
  };
  const install = async (agent, source) => {
    if (closing || !ordinaryRoot(agent) || !scopeChainOf(scopeOf(agent.ctx)).includes(composition)) return;
    const existing = states.get(agent); if (existing) return existing.tail;
    const state = { agent, tail: Promise.resolve(), disposers: [], closed: false };
    states.set(agent, state);
    try {
      await ctx.hermesRoles.ensureForAgent(agent, source);
      if (state.closed) return;
      state.disposers.push(agent.ctx.tools.guard(exec => exec.agent === agent && blocked(state, exec.name)
        ? 'Delegation is disabled by this conversation’s saved Hermes role selection.' : undefined));
      state.disposers.push(agent.ctx.systemPrompt.section({ name: 'hermes:role-selection',
        order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1,
        text: () => state.record === undefined ? '' : state.record.pair.implementer === null ? COMBINED : ORCHESTRATOR }));
      state.disposers.push(agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        // The model sources are read again before this step's routes are resolved: a role that was re-pointed in
        // Inference Brain takes effect now, not at the next look at the dialog. The service reads again when the last read is
        // 3 s old and bounds the wait; a failed read keeps the last table, so a down source never blocks the turn.
        try { await ctx.hermesRoles.refresh?.(); } catch (error) { warning(error); }
        // Native selection events may have queued their idle refresh just as
        // a prompt wakes the agent. This admission boundary owns the next
        // route snapshot even when that earlier idle callback had to defer.
        await reconcile(state, { initialize: true });
        if (state.routeError) throw state.routeError;
        if (state.record) {
          // A catalog refresh can remove an artifact without editing the saved
          // choice. Reject that exact pair at admission, never pick a default.
          ctx.hermesRoles.routeFor(state.record.pair.orchestrator, state.record.pair.efforts?.orchestrator);
          if (state.record.pair.implementer !== null) ctx.hermesRoles.routeFor(state.record.pair.implementer, state.record.pair.efforts?.implementer);
        }
        // The native loop captures the complete model choice before assembly.
        // A late refresh affects a later step; this request keeps its snapshot.
        const selected = context.modelSelection;
        // dsh fixed this step's model before the refresh above could install the chosen route: the snapshot still names
        // another model (the generic Hermes entry, or the previous route). Refuse the step; never answer it on that model.
        if (state.record !== undefined && selected !== undefined && state.route !== undefined
          && (selected.provider !== state.route.provider || selected.model !== state.route.model))
          throw new LlmError(NOT_READY, 'HERMES_CATALOG_KEY');
        const roleMode = state.record !== undefined;
        const info = selected !== undefined && roleMode ? await ctx.llm.resolveModelInfo(selected.provider, selected.model) : undefined;
        const limits = [info?.defaultMaxTokens, info?.context?.contextWindow === undefined ? undefined
          : Math.max(1, Math.floor(info.context.contextWindow / 4))].filter(Number.isSafeInteger);
        const maxTokens = limits.length ? Math.min(...limits) : undefined;
        const value = await next();
        state.assembledMaxTokens = roleMode ? maxTokens : undefined;
        return value;
      }, { prepend: true }));
      state.disposers.push(agent.ctx.on('agent/request', async (_payload, next) => {
        const options = await next();
        if (state.assembledMaxTokens === undefined) return options;
        return { ...options, maxTokens: Math.min(options.maxTokens ?? state.assembledMaxTokens, state.assembledMaxTokens) };
      }, { prepend: true }));
      await reconcile(state, { initialize: true });
    } catch (error) { await remove(agent); throw error; }
  };
  ctx.on('agent/created', ({ agent, source }) => install(agent, source ?? 'unknown'));
  ctx.on('agent/disposed', ({ agent }) => remove(agent));
  ctx.on('agent/status', ({ agent, status }) => {
    const state = states.get(agent);
    if (!state) return;
    if (status === 'idle') return reconcile(state).catch(warning);
    if (status !== 'running') return;
    // This synchronous notification precedes the native step's model capture.
    // Recovered catalog entries must take effect before prompt/tool assembly.
    try {
      const record = (ctx.hermesRoles.isRoleModeFor?.(agent) ?? true) ? ctx.hermesRoles.recordFor(agent) : undefined;
      if (!record) return;
      const route = ctx.hermesRoles.routeFor(record.pair.orchestrator, record.pair.efforts?.orchestrator);
      if (record.pair.implementer !== null) ctx.hermesRoles.routeFor(record.pair.implementer, record.pair.efforts?.implementer);
      agent.model.select(route);
    } catch (error) { state.routeError = error; }
  });
  ctx.on('hermes-roles/changed', sessionId => Promise.all([...states.values()].filter(state => state.agent.id === sessionId).map(state => reconcile(state))));
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection') return;
    for (const state of states.values()) if (state.agent.session === session) return reconcile(state);
  });
  ctx.on('tools/change', () => { for (const state of states.values()) restrict(state); });
  ctx.effect(() => async () => { closing = true; await Promise.all([...states.keys()].map(remove)); });
  for (const agent of ctx.agents.list()) await install(agent, 'unknown');
}
