import { zod as z, carrierKeyOf } from './dsh/sdk.js';
import { identityOf, normalizeIdentity } from './selection-store.js';
import { makeRoleRemoteSpec } from './remote-spec.js';
import { ownerOf } from './selection-id.js';
import { nativeChoiceProjection, applyNativeChoice } from './projections.js';

const schemas = makeRoleRemoteSpec(z).schemas;
const OWNED_ROLE = /^hermesbrain-role-(?:cloud-)?[a-f0-9]{64}(?:-compact)?$/u;
const SLOTS = ['orchestrator', 'implementer'];
// D22: a turn that starts 3 s or more after the last read reads the sources again (turns within 3 s share that read); after a
// read that failed (it ran into the time limit) the next attempt waits 30 s, so a daemon that hangs costs one 5 s wait, not one per turn.
const REFRESH_EVERY_MS = 3_000, FAILED_REFRESH_EVERY_MS = 30_000, REFRESH_TIMEOUT_MS = 5_000;
// What an unusable entry says in a refusal (English: the dialog shows its own German copy by code).
const WHY = { 'missing-key': 'its credential is not available', 'mode-unsupported': 'it states a runtime mode this setup does not apply',
  unavailable: 'its model cannot be started', 'target-missing': 'its model is no longer in the catalog' };

export class RoleHostError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RoleHostError'; this.code = code;
  }
}
function cancelled(signal) {
  if (signal?.aborted) throw new RoleHostError('aborted', 'Role selection was cancelled.');
}
function ordinaryRoot(header) {
  return header.origin !== 'subagent' && !(header.delegationDepth > 0) &&
    (header.parentSession === undefined || header.parentSession === null || header.isSeeded === true);
}
function selection(value) {
  if (!value || typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model ||
    value.reasoningEffort !== undefined && typeof value.reasoningEffort !== 'string') return undefined;
  return Object.freeze({ provider: value.provider, model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }) });
}
function hermesMode(value) {
  return value?.model === 'hermes-brain' &&
    (value.provider === 'hermesbrain' || value.provider === 'hermes-brain' || OWNED_ROLE.test(value.provider));
}
function logSelection(events) {
  const state = events.reduce(applyNativeChoice, nativeChoiceProjection.init());
  return selection(state.pending ?? state.lastUsed);
}
function sameIdentity(left, right) {
  return Object.keys(left).every(field => left[field] === right[field]);
}
function busyAgent(agent) {
  return agent.status !== 'idle' || (agent.inbox?.nextTurn.length ?? 0) > 0 || (agent.inbox?.nextStep.length ?? 0) > 0;
}
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}
// The wire state is built from allowlists: only the fields the protocol names leave the host, so a source
// that carries a path, a hint or a credential in one of its objects cannot put it on the wire.
const picker = schema => { const names = Object.keys(schema.shape); return value => Object.fromEntries(names.filter(name => value[name] !== undefined).map(name => [name, value[name]])); };
const wireEntry = picker(schemas.entry), wireSource = picker(schemas.source), wireGroup = picker(schemas.group);

/**
 * Plain controller. The containing plugin owns services, RPC and lifecycle. `sources` is the source registry
 * (sources/registry.js): the host asks it for entries and routes and knows no source by name.
 */
export async function createRoleHost(ctx, { sources, store, now = Date.now, refreshEveryMs = REFRESH_EVERY_MS, failedRefreshEveryMs = FAILED_REFRESH_EVERY_MS,
  refreshTimeoutMs = REFRESH_TIMEOUT_MS, compatiblePresets } = {}) {
  if (!ctx?.agents?.get || !ctx.agents.list || !ctx.sessionProjections?.register || !sources?.snapshot || !sources.routeFor || !store?.choose)
    throw new TypeError('Role host requires native agent lookup, the source registry and the selection store.');
  const nativeChoiceHandle = await ctx.sessionProjections.register(nativeChoiceProjection);
  const writing = new Set();
  const initialNative = new WeakMap();
  const presets = compatiblePresets === undefined ? undefined : new Set(compatiblePresets);
  const supportsPreset = id => presets === undefined || presets.has(id);
  const presetOf = agent => {
    const service = ctx.get?.('agentPresets') ?? ctx.agentPresets;
    return service?.presetForSession?.(agent.session) ?? agent.session.header.agentPreset;
  };
  const externalRuns = new Map(), externalOwners = new Map();
  const forgetOwner = agent => {
    for (const runId of externalRuns.get(agent) ?? []) externalOwners.delete(runId);
    externalRuns.delete(agent);
  };
  // The public carrier key is the exact delegating parent (not an ID guessed
  // from payloads). Observe accepted activations; end follows native teardown.
  // This host must mount before activations: the public API has no snapshot of
  // already-published external runs, so pre-mount runs cannot be reconstructed.
  ctx.on?.('subagent/start', function (info) {
    if (info.local !== false || externalOwners.has(info.runId)) return;
    const parent = carrierKeyOf(this);
    if (!parent || ctx.agents.get(parent.id) !== parent) return;
    const runs = externalRuns.get(parent) ?? new Set();
    runs.add(info.runId); externalRuns.set(parent, runs); externalOwners.set(info.runId, parent);
  });
  ctx.on?.('subagent/end', info => {
    const parent = externalOwners.get(info.runId);
    if (!parent) return;
    externalOwners.delete(info.runId);
    const runs = externalRuns.get(parent); runs.delete(info.runId);
    if (!runs.size) externalRuns.delete(parent);
  });
  ctx.on?.('agent/disposed', ({ agent }) => { forgetOwner(agent); initialNative.delete(agent); });
  ctx.effect?.(() => () => { externalRuns.clear(); externalOwners.clear(); });

  const nativeSelectionFor = agent => {
    const state = nativeChoiceHandle.stateOf(agent.session);
    if (state?.pending !== undefined && state.pending !== null) return selection(state.pending);
    if (state?.lastUsed !== undefined && state.lastUsed !== null) return selection(state.lastUsed);
    if (initialNative.has(agent)) return initialNative.get(agent);
    // Native options are initial intent only for an actually empty fresh root.
    // Existing history without durable evidence must not be guessed from pins.
    if (ordinaryRoot(agent.session.header) && !agent.session.header.isSeeded &&
      agent.session.seq === 0 && agent.session.firstLiveSeq === 0 && agent.session.inheritedEventCount === 0)
      return selection(agent.options);
    return undefined;
  };
  const isRoleModeFor = agent => supportsPreset(presetOf(agent)) && hermesMode(nativeSelectionFor(agent));
  const recordFor = agent => ordinaryRoot(agent.session.header) && supportsPreset(presetOf(agent))
    ? store.read(identityOf(agent.session)) : undefined;
  const busy = (agent, { ownWrite = false } = {}) => {
    if (!ordinaryRoot(agent.session.header) || busyAgent(agent) || externalRuns.has(agent) || !ownWrite && writing.has(agent.id)) return true;
    return ctx.agents.list().some(child => child !== agent &&
      (busyAgent(child) || externalRuns.has(child)) && ctx.subagents.rootOf(child) === agent);
  };

  async function coldTarget(id, { signal, body = false } = {}) {
    cancelled(signal);
    const stat = await ctx.sessionPersistence?.stat(id, { signal });
    cancelled(signal);
    if (!stat) throw new RoleHostError('session-not-found', 'The selected session does not exist.');
    const header = stat.header;
    let log;
    if (body || header.isSeeded) {
      if (!ctx.sessionQuery?.readSession) throw new RoleHostError('session-unavailable', 'Exact session metadata is unavailable.');
      log = await ctx.sessionQuery.readSession(id);
      cancelled(signal);
    }
    const inherited = header.isSeeded ? log?.inheritedEventCount : 0;
    const identity = normalizeIdentity({ ...header, firstLiveSeq: inherited });
    if (log && !sameIdentity(identity, normalizeIdentity({ ...log.session, firstLiveSeq: log.inheritedEventCount })))
      throw new RoleHostError('identity-conflict', 'The session identity changed during observation.');
    const preset = log?.events.findLast(event => event.type === 'agent-preset/selected')?.data?.agentPreset ?? header.agentPreset;
    return { header, identity, boundarySeq: log?.events.length ?? stat.eventCount,
      nativeSelection: log && logSelection(log.events), preset };
  }

  async function ensureForAgent(agent, source) {
    if (!ordinaryRoot(agent.session.header) || !supportsPreset(presetOf(agent))) return undefined;
    // Native setup may append permission/cwd facts before agent/created. The
    // source and constructor offset prove freshness; total log length does
    // not. Match SessionController's public initial default exactly once.
    if (source === 'startup' && !agent.session.header.isSeeded && agent.session.firstLiveSeq === 0 && !initialNative.has(agent)) {
      const defaults = ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel;
      initialNative.set(agent, selection(defaults?.currentSelection?.() ?? agent.options));
    }
    const identity = identityOf(agent.session), existing = store.read(identity);
    if (existing || source !== 'startup') return existing;
    if (!identity.isSeeded) {
      // A constructor seed means replay, even if an upstream caller labels its
      // publication startup. It does not authorize adopting today's defaults.
      if (agent.session.firstLiveSeq !== 0) return undefined;
      return store.initializeFresh(identity, { source: 'startup' });
    }
    if (!identity.parentSession) return undefined;
    const parent = ctx.agents.get(identity.parentSession);
    let parentIdentity;
    if (parent) parentIdentity = identityOf(parent.session);
    else {
      try { parentIdentity = (await coldTarget(identity.parentSession)).identity; }
      catch (error) { if (error.code === 'session-not-found') return undefined; throw error; }
    }
    return store.initializeFresh(identity, { source: 'fork', parentIdentity, forkCut: identity.firstLiveSeq });
  }

  // One read of every source. A source that is down or broken answers with its status, never with an error, so the
  // state of the sources that work is still returned; only an abort rejects. A forced read also picks up an edited
  // endpoints file and counts as the refresh of the turn that follows.
  let refreshedAt = -Infinity, holdMs = refreshEveryMs, refreshing;
  const snapshotOf = async (refresh, signal) => {
    cancelled(signal);
    let snapshot;
    try { snapshot = await sources.snapshot({ refresh, signal }); }
    catch (error) { cancelled(signal); throw error; }
    cancelled(signal);
    if (refresh) { refreshedAt = now(); holdMs = refreshEveryMs; }
    return snapshot;
  };
  const stateFor = (snapshot, target) => {
    const defaults = store.defaults();
    const record = target === undefined ? undefined : store.read(target.identity);
    return freeze(schemas.state.parse({ managed: record !== undefined, legacy: target !== undefined && record === undefined,
      pair: target === undefined ? defaults : record?.pair ?? null, defaults, revision: record?.revision ?? 0,
      busy: target?.agent ? busy(target.agent) : false,
      sources: snapshot.sources.map(wireSource),
      groups: snapshot.groups.map(group => wireGroup({ ...group, entries: group.entries.map(wireEntry) })) }));
  };

  /**
   * The policy calls this when a turn starts (D22): the sources are read again when the last read is 3 s old or more, within 5 s,
   * and calls in flight share one read. A read that failed holds the next attempt back for 30 s; the last state stays in force.
   */
  const refresh = () => {
    if (refreshing) return refreshing;
    if (now() - refreshedAt < holdMs) return Promise.resolve();
    refreshedAt = now(); holdMs = refreshEveryMs;
    refreshing = sources.snapshot({ refresh: true, signal: AbortSignal.timeout(refreshTimeoutMs) })
      .then(() => undefined, () => {
        refreshedAt = now(); holdMs = failedRefreshEveryMs;
        ctx.logger?.warn('hermes-roles: the model sources could not be refreshed; the last state stays in force.');
      })
      .finally(() => { refreshing = undefined; });
    return refreshing;
  };

  async function get(request = {}, { signal } = {}) {
    const parsed = schemas.request.parse(request);
    const snapshot = await snapshotOf(true, signal);
    if (parsed.sessionId === undefined) return stateFor(snapshot);
    const agent = ctx.agents.get(parsed.sessionId);
    const target = agent ? { identity: identityOf(agent.session), agent } : await coldTarget(parsed.sessionId, { signal });
    cancelled(signal);
    return stateFor(snapshot, target);
  }

  // A slot takes an entry that lists it and is selectable. What the saved pair already holds stays valid when it
  // is gone or cannot be chosen any more (the other slot can still be repaired), but never into a slot it does not list.
  // A chosen level is checked the same way: the entry must offer it, or the id and the level must be unchanged from
  // the pair already held, so a level that can no longer be checked does not block repairing the other slot.
  const validatePair = (pair, previous, snapshot) => {
    for (const slot of SLOTS) {
      const id = pair[slot], level = pair.efforts?.[slot];
      if (id === null) {
        if (level !== undefined) throw new RoleHostError('unavailable-effort', 'The selected reasoning level is not offered by the entry.');
        continue;
      }
      const entry = snapshot.entries.get(id), unchanged = id === previous?.pair[slot];
      if (entry && !entry.slots.includes(slot)) throw new RoleHostError('slot-not-allowed', `The selected entry cannot be the ${slot}.`);
      if (!(unchanged || entry?.selectable)) {
        if (entry) throw new RoleHostError('unavailable-model', `The selected entry cannot be chosen: ${WHY[entry.reason] ?? 'it is not available'}.`);
        const owner = snapshot.sources.find(source => source.id === ownerOf(id));
        throw new RoleHostError('unavailable-model', owner && owner.status !== 'ok'
          ? 'The source of the selected entry does not answer.' : 'The selected entry is not currently available.');
      }
      if (level !== undefined) {
        if (entry && entry.efforts?.includes(level)) continue;
        if (unchanged && level === previous?.pair.efforts?.[slot]) continue;
        throw new RoleHostError('unavailable-effort', 'The selected reasoning level is not offered by the entry.');
      }
    }
  };
  const assertTarget = (target, signal, ownWrite = false) => {
    cancelled(signal);
    if (!ordinaryRoot(target.header)) throw new RoleHostError('child-session', 'Role selection belongs to an ordinary conversation, not a child.');
    if (!supportsPreset(target.agent ? presetOf(target.agent) : target.preset))
      throw new RoleHostError('unsupported-preset', 'This agent preset does not use Inference Brain roles. Choose the Standard preset or configure role support for this preset.');
    if (target.agent && busy(target.agent, { ownWrite })) throw new RoleHostError('busy', 'The conversation or its descendants are still working.');
    if (!hermesMode(target.agent ? nativeSelectionFor(target.agent) : target.nativeSelection))
      throw new RoleHostError('native-selection-changed', 'Select Hermes in the native model picker before editing Hermes roles.');
  };

  async function set(request, { signal } = {}) {
    const parsed = schemas.choose.parse(request);
    const snapshot = await snapshotOf(true, signal);
    if (parsed.sessionId === undefined) {
      const defaults = store.defaults();
      validatePair(parsed.pair, defaults === null ? undefined : { pair: defaults }, snapshot);
      cancelled(signal);
      await store.choose(undefined, parsed.pair);
      await ctx.parallel?.('hermes-roles/changed', undefined);
      return stateFor(snapshot);
    }
    let agent = ctx.agents.get(parsed.sessionId);
    let target = agent ? { header: agent.session.header, identity: identityOf(agent.session), agent }
      : await coldTarget(parsed.sessionId, { signal, body: true });
    // A cold session can become live during observation. Use the exact live
    // ownership and gate at admission rather than editing its stale cold read.
    agent = ctx.agents.get(parsed.sessionId);
    if (agent && agent !== target.agent) {
      const identity = identityOf(agent.session);
      if (!sameIdentity(identity, target.identity)) throw new RoleHostError('identity-conflict', 'The session identity changed during observation.');
      target = { header: agent.session.header, identity, agent };
    }
    assertTarget(target, signal);
    validatePair(parsed.pair, store.read(target.identity), snapshot);
    const commit = async ownedSignal => {
      if (ownedSignal?.aborted) throw new RoleHostError('aborted', 'Role selection was cancelled.');
      assertTarget(target, signal, true);
      // Re-read at the reserved boundary; stale CAS and model membership never
      // mutate pair/defaults, and a failure leaves native routing untouched.
      validatePair(parsed.pair, store.read(target.identity), snapshot);
      return store.choose(target.identity, parsed.pair, { expectedRevision: parsed.expectedRevision,
        ...(target.boundarySeq === undefined && !target.agent ? {} : { boundarySeq: target.agent?.session.seq ?? target.boundarySeq }) });
    };
    writing.add(parsed.sessionId);
    try {
      if (target.agent) {
        if (typeof target.agent.runMaintenance !== 'function') throw new RoleHostError('busy', 'The agent cannot reserve an idle selection boundary.');
        // Native reservation throws synchronously for hidden maintenance even
        // when public status is idle. Keep durable write errors distinct.
        let operation;
        try { operation = target.agent.runMaintenance(commit); }
        catch (cause) { throw new RoleHostError('busy', 'The conversation is not at an idle selection boundary.', cause); }
        await operation;
      } else await commit();
    } finally { writing.delete(parsed.sessionId); }
    await ctx.parallel?.('hermes-roles/changed', parsed.sessionId);
    return stateFor(snapshot, target);
  }

  return Object.freeze({ get, set, refresh, ensureForAgent, recordFor, nativeSelectionFor, isRoleModeFor,
    routeFor: (id, effort) => sources.routeFor(id, effort), compactRouteFor: id => sources.compactRouteFor(id),
    compactRouteForRoute: (provider, model) => sources.compactRouteForRoute(provider, model) });
}
