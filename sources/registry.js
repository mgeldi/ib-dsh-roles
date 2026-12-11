// The one object the host and the service talk to (design 3.1): it asks every source in parallel for
// its groups and sends a route request to the source that owns the id. It knows no source by name.
import { LlmError } from '../dsh/sdk.js';
import { assertSource } from './source.js';

const TIERS = { candidates: 0, all: 1 };
const OWN_PROVIDER_PREFIX = 'hermesbrain-role-';   // every provider a source registers starts with it
const ABSENT = 'The selected model is absent from the current catalog; choose a replacement explicitly.';

/** @returns {{add, snapshot, routeFor, compactRouteFor, compactRouteForRoute, dispose}} */
export function createSourceRegistry() {
  const sources = new Map();
  const ownerOf = id => {
    for (const source of sources.values()) if (source.owns(id)) return source;
    throw new LlmError(ABSENT, 'HERMES_CATALOG_KEY');
  };
  return {
    /** Registers a source (see assertSource) and returns it. */
    add(source) {
      assertSource(source);
      if (sources.has(source.id)) throw new Error(`Model source "${source.id}" is already registered.`);
      sources.set(source.id, source);
      return source;
    },

    /**
     * `{ sources: [{id, status, message?, note?}], groups, entries }`: groups sorted by tier, then order, then
     * registration, in the wire form (`source` added, `order` dropped); entries by selection id. A source that
     * fails in a way it should not is reported as status 'error'; only an abort rejects.
     */
    async snapshot(options = {}) {
      const answers = await Promise.all([...sources.values()].map(async source => {
        try { return await source.snapshot(options); }
        catch (error) {
          if (options.signal?.aborted) throw error;
          return { status: 'error', message: `Die Quelle „${source.id}“ konnte nicht gelesen werden.`, groups: [] };
        }
      }));
      const groups = [], entries = new Map(), states = [];
      [...sources.values()].forEach((source, index) => {
        const { status, message, note, groups: own = [] } = answers[index];
        states.push({ id: source.id, status, ...(message ? { message } : {}), ...(note ? { note } : {}) });
        for (const { order = 0, ...group } of own) groups.push({ at: groups.length, order, group: { ...group, source: source.id } });
      });
      groups.sort((a, b) => TIERS[a.group.tier] - TIERS[b.group.tier] || a.order - b.order || a.at - b.at);
      for (const { group } of groups) for (const entry of group.entries) if (!entries.has(entry.id)) entries.set(entry.id, entry);
      return { sources: states, groups: groups.map(({ group }) => group), entries };
    },

    routeFor: (id, effort) => ownerOf(id).routeFor(id, effort),
    compactRouteFor: id => ownerOf(id).compactRouteFor(id),

    /** The compact sibling of a provider a source owns; undefined for a provider no source registered (a native one). */
    compactRouteForRoute(provider, model) {
      for (const source of sources.values()) {
        const route = source.compactRouteForRoute(provider, model);
        if (route) return route;
      }
      // A provider of ours that no source knows any more belongs to a choice that is gone: refuse, never substitute.
      if (typeof provider === 'string' && provider.startsWith(OWN_PROVIDER_PREFIX)) throw new LlmError(ABSENT, 'HERMES_CATALOG_KEY');
      return undefined;
    },

    dispose() {
      const failures = [];
      for (const source of sources.values()) { try { source.dispose(); } catch (error) { failures.push(error); } }
      sources.clear();
      if (failures.length) throw new AggregateError(failures, 'A model source failed to dispose.');
    },
  };
}
