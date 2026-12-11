'use strict';

// The seat store: one immutable snapshot and one async generation per scope (a conversation, or
// the start screen), so navigation never moves a result into another scope. No browser, React,
// socket or model-control dependency. The dialog's draft is not here: it is local to the dialog.
function freezeCopy(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(freezeCopy));
  if (value && typeof value === 'object') return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freezeCopy(item)])));
  return value;
}

// What went wrong, as a kind that strings.cjs has a sentence for.
function failureKind(error, saving) {
  const code = error?.code;
  if (code === 'unsupported-preset') return 'unsupported-preset';
  if (code === 'revision-conflict') return 'conflict';
  if (code === 'busy' || code === 'session-busy' || code === 'session/writer-held') return 'busy';
  if (['unavailable-model', 'model-unavailable', 'slot-not-allowed', 'choice-unavailable', 'unavailable-effort'].includes(code)) return 'unavailable';
  return saving ? 'save' : 'load';
}

// The optional reasoning levels per slot: string levels for the two slots and nothing else.
const SLOTS = ['orchestrator', 'implementer'];
const validEfforts = efforts => efforts === undefined || (typeof efforts === 'object' && !Array.isArray(efforts) &&
  Object.entries(efforts).every(([slot, level]) => SLOTS.includes(slot) && typeof level === 'string' && level !== ''));

const validPair = pair => typeof pair?.orchestrator === 'string' && pair.orchestrator !== '' &&
  (pair.implementer === null || (typeof pair.implementer === 'string' && pair.implementer !== '')) && validEfforts(pair.efforts);

// A level that is absent equals a level that is absent; an explicit one must match.
const sameEfforts = (a, b) => SLOTS.every(slot => (a?.efforts?.[slot] ?? null) === (b?.efforts?.[slot] ?? null));

const samePair = (a, b) => a.orchestrator === b.orchestrator && (a.implementer ?? null) === (b.implementer ?? null) && sameEfforts(a, b);

function createRoleClient(api, { now = Date.now, ttlMs = 30000 } = {}) {
  const scopes = new Map();
  let disposed = false;
  function scope(sessionId) {
    const key = sessionId === undefined ? null : sessionId;
    if (scopes.has(key)) return scopes.get(key);
    let snapshot = Object.freeze({ status: 'idle', value: null, saving: false, saved: false, error: null });
    let generation = 0, pendingRead, loadedAt = -Infinity;
    const listeners = new Set();
    const request = () => sessionId === undefined ? {} : { sessionId };
    const publish = change => {
      if (disposed) return;
      snapshot = Object.freeze({ ...snapshot, ...change });
      for (const listener of listeners) listener();
    };
    const seat = {
      sessionId,
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      observed: () => listeners.size > 0,
      acceptDefaults(defaults) {
        if (sessionId !== undefined || disposed || snapshot.saving || !snapshot.value || !defaults) return;
        // A durable conversation choice also commits the default of new conversations. Keep an
        // already-visited start screen coherent, while other conversations keep their own pair.
        // Invalidate any older start-screen read.
        generation++;
        loadedAt = now();
        publish({ value: freezeCopy({ ...snapshot.value, pair: defaults, defaults }), saved: false, error: null });
      },
      load({ force = false } = {}) {
        if (disposed || snapshot.saving) return Promise.resolve(false);
        if (pendingRead) return pendingRead;
        if (!force && snapshot.value && now() - loadedAt < ttlMs) return Promise.resolve(true);
        const token = ++generation;
        publish({ status: snapshot.value ? 'ready' : 'loading', error: null });
        const operation = Promise.resolve().then(() => api.get(request())).then(result => {
          if (disposed || token !== generation) return false;
          if (!result?.ok) throw result?.error;
          loadedAt = now();
          publish({ status: 'ready', value: freezeCopy(result.value), error: null });
          return true;
        }).catch(error => {
          if (disposed || token !== generation) return false;
          publish({ status: snapshot.value ? 'ready' : 'error', error: failureKind(error, false), saved: false });
          return false;
        }).finally(() => { if (pendingRead === operation) pendingRead = undefined; });
        pendingRead = operation;
        return operation;
      },
      /** Saves the whole pair `{ orchestrator, implementer | null, efforts? }` in one durable call. */
      async apply(pair) {
        const current = snapshot.value;
        if (disposed || snapshot.saving || !current || current.busy || !validPair(pair)) return false;
        const existing = sessionId === undefined ? current.pair ?? current.defaults : current.pair;
        if (existing && samePair(existing, pair)) return true;
        const token = ++generation;
        // Synchronous guard: even a second click on a button that has not yet re-rendered cannot
        // race another durable write or change the displayed saved pair.
        publish({ saving: true, saved: false, error: null });
        try {
          const result = await api.set({ ...request(), pair: { orchestrator: pair.orchestrator, implementer: pair.implementer, ...(pair.efforts ? { efforts: pair.efforts } : {}) }, ...(sessionId === undefined ? {} : { expectedRevision: current.revision }) });
          if (disposed || token !== generation) return false;
          if (!result?.ok) throw result?.error;
          loadedAt = now();
          publish({ status: 'ready', value: freezeCopy(result.value), saving: false, saved: true, error: null });
          if (sessionId !== undefined) scopes.get(null)?.acceptDefaults(result.value.defaults);
          return true;
        } catch (error) {
          if (disposed || token !== generation) return false;
          publish({ saving: false, saved: false, error: failureKind(error, true) });
          return false;
        }
      },
    };
    scopes.set(key, seat);
    return seat;
  }
  return {
    scope,
    refreshObserved: () => Promise.all([...scopes.values()].filter(seat => seat.observed()).map(seat => seat.load({ force: true }))),
    dispose() { disposed = true; scopes.clear(); },
  };
}

// The button belongs to the generic Inference Brain entry of dsh's own model seat and to the
// plugin's own routes (provider hermesbrain-role-*), nothing else.
function isHermesSelection(selection) {
  return selection?.model === 'hermes-brain' && typeof selection.provider === 'string' && (selection.provider === 'hermesbrain' ||
    (selection.provider.startsWith('hermesbrain-role-') && selection.provider.length > 'hermesbrain-role-'.length));
}

function showHermesRoles(directory) {
  return isHermesSelection(directory?.current) && (!directory.pending || isHermesSelection(directory.pending));
}

module.exports = { createRoleClient, failureKind, isHermesSelection, showHermesRoles };
