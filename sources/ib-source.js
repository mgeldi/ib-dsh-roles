// Source "ib": Inference Brain (design 3.2). Entries come from sources/ib-catalog.js; every routable
// entry gets one provider (and a -compact sibling) behind the shared Hermes router, which loads the
// entry's model before a request. The wire `model` is the role name for a role and the key for a model.
import { createHash } from 'node:crypto';
import { launchEnvironmentOf, assertUsableApiKey, LlmError, credentialRef, ContextProbingAdapter,
  HermesRoutingAdapter, resolveHermesProfiles, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from '../dsh/sdk.js';
import { ownerOf } from '../selection-id.js';
import { IbError } from './ib-catalog.js';
import { AUTO_EFFORT } from './ib-efforts.js';
import { FALLBACK_BASE_URL, IbPiAiAdapter, wireProtocol } from '../runtime/ib-transport.js';

const MODEL = 'hermes-brain';             // the model id dsh sees on every route; the wire name replaces it in the payload
const PUBLIC_LABEL = 'Inference Brain';
export { FALLBACK_BASE_URL };
const DISPOSED = 'The Inference Brain source is disposed.';
const ABSENT = 'The selected Inference Brain model or role is absent from the current catalog; choose a replacement explicitly.';
const NO_EFFORT = 'The selected reasoning level is not offered by this model; choose another explicitly.';
const DOWN = new Set(['connection-error', 'timeout']);   // IbError codes of an unreachable daemon; any other failure is 'error'

/** The provider of a selection id: `<key>` keeps the id it had before roles existed, so old conversations resolve. */
export function ibProvider(id) {
  return 'hermesbrain-role-' + createHash('sha256').update(id).digest('hex');
}

const emptyGroups = () => [
  { id: 'ib-roles', tier: 'candidates', order: 10, entries: [] },
  { id: 'ib-models', tier: 'all', order: 100, entries: [] },
];

function refusalOf(entry) {
  if (entry.reason === 'mode-unsupported') return `The Inference Brain role "${entry.label}" states a runtime mode, which this setup does not apply; choose another role.`;
  return `The model of the Inference Brain role "${entry.label}" is not available; choose a replacement explicitly.`;
}

/**
 * `catalog.get({refresh, signal})` answers normalizeIb()'s result (IbCatalog, or a fake in a test).
 * `baseURL` overrides the public port's address; without it /gateway decides, then FALLBACK_BASE_URL.
 */
export function createIbSource(ctx, { catalog, baseURL, apiKeyRef, sharedRouting = ctx.get('hermesRouting') } = {}) {
  if (!catalog?.get || !sharedRouting?.router || typeof sharedRouting.registerModelKeys !== 'function')
    throw new Error('The Inference Brain source requires the shared Hermes routing service and a catalog.');
  if (baseURL !== undefined) {
    const url = new URL(baseURL);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('The Inference Brain source requires a host-configured HTTP endpoint.');
  }
  const ref = apiKeyRef === undefined ? undefined : credentialRef(apiKeyRef);
  let profiles = new Map(), routes = new Map(), providers = new Map(), refusals = new Map(), lastKeys = new Map();
  let registration, releaseKeys, installed, installedSignature, effectiveBaseURL = baseURL ?? FALLBACK_BASE_URL;
  let lastGroups;   // the groups of the last good read, as they are listed while the daemon does not answer
  let disposed = false, tail = Promise.resolve();
  const inner = new IbPiAiAdapter({ profiles: () => profiles,
    resolveApiKey: async () => {
      if (ref === undefined) return 'hermes-local'; // Nonsecret local API transport sentinel.
      const credentials = ctx.get('credentials');
      const hit = credentials ? (await credentials.resolve(ref))?.value : launchEnvironmentOf(ctx).get(ref)?.value;
      if (!hit) throw new LlmError('The Inference Brain route credential is unavailable.', 'MISSING_CREDENTIAL');
      return assertUsableApiKey(hit, 'hermes-role-selector', ref);
    },
    resolveAttachments: () => ctx.get('attachments'),
  });
  // Do not ask active endpoint metadata during UI resolution: its context and modalities might
  // describe another model. The catalog's own data is the owner of both.
  const probing = new ContextProbingAdapter(inner, { probeFor: () => undefined });
  class InternalAdapter extends HermesRoutingAdapter {
    // Exact saved selections stay resolvable, while the stock picker keeps its one generic entry
    // instead of listing the transport siblings.
    listModels() { return Promise.resolve([]); }
  }
  const adapter = new InternalAdapter(probing, { router: sharedRouting.router });

  /** Registers the providers of one refresh; on any failure the previous profiles, keys and routes stay in force. */
  function install(data) {
    // The same refresh again, or a new read that says what the one in force said: nothing to register. A turn reads every few
    // seconds (D22), so a read that changed nothing must not replace the profiles and keys of a running conversation.
    const signature = JSON.stringify([data.models, data.roles, data.baseURL]);
    if (data === installed || signature === installedSignature) { installed = data; return; }
    // The address of the public port: the setting, else what /gateway says, else the one the last good read had (a /gateway
    // that fails once does not move the routes to another port), else the fallback.
    const base = baseURL ?? data.baseURL ?? effectiveBaseURL;
    const raw = {}, nextRoutes = new Map(), nextProviders = new Map(), nextRefusals = new Map(), keys = new Map(), wires = new Map();
    const add = (id, key, wire, input, context, efforts = []) => {
      const provider = ibProvider(id), compactProvider = provider + '-compact';
      const contextWindow = context > 0 ? context : DEFAULT_CONTEXT_WINDOW;
      const profile = { baseURL: base, displayName: PUBLIC_LABEL, hermesModel: key, contextProbe: false,
        ...(ref === undefined ? {} : { apiKeyEnv: apiKeyRef }),
        models: [{ id: MODEL, name: PUBLIC_LABEL, input: [...input], contextWindow,
          maxTokens: Math.min(DEFAULT_MAX_TOKENS, Math.max(1, Math.floor(contextWindow / 4))) }] };
      const register = (name, effort, compact = false) => {
        raw[name] = compact ? { ...profile, disableThinking: true } : profile;
        keys.set(name, key);
        wires.set(name, { key, wire, effort });
        nextProviders.set(name, id);
        return Object.freeze({ provider: name, model: MODEL });
      };
      const route = register(provider);
      const compact = register(compactProvider, undefined, true);
      // Each choice uses the same loaded model. Its provider carries its explicit request value.
      const variants = new Map(efforts.filter(effort => effort !== AUTO_EFFORT)
        .map(effort => [effort, register(ibProvider(JSON.stringify([id, effort])), effort)]));
      nextRoutes.set(id, { route, compact, variants, auto: efforts.includes(AUTO_EFFORT) });
    };
    for (const { entry, key, input } of data.models) add(entry.id, key, key, input, entry.context, entry.efforts);
    for (const { entry, name, target } of data.roles) {
      if (entry.selectable) add(entry.id, target.key, name, target.input, target.entry.context, entry.efforts);
      else nextRefusals.set(entry.id, refusalOf(entry));
    }
    const next = resolveHermesProfiles(raw, { protocolFor: (provider, _source, protocol) => wireProtocol(protocol, wires.get(provider), sharedRouting.router) });
    const previous = profiles;
    let nextRelease, replacedKeys = false;
    try {
      if (releaseKeys) { releaseKeys.replace(keys); replacedKeys = true; }
      else nextRelease = sharedRouting.registerModelKeys(keys);
      profiles = next;
      if (registration) registration.replace([...next.keys()]);
      else if (next.size) registration = ctx.llm.registerAdapter([...next.keys()], adapter);
    } catch (error) {
      profiles = previous;
      if (replacedKeys) releaseKeys.replace(lastKeys);
      nextRelease?.(); throw error;
    }
    if (nextRelease) releaseKeys = nextRelease;
    lastKeys = new Map(keys); installed = data; installedSignature = signature; routes = nextRoutes; providers = nextProviders; refusals = nextRefusals; effectiveBaseURL = base;
  }

  const load = options => {
    const run = tail.then(async () => {
      if (disposed) throw new Error(DISPOSED);
      options.signal?.throwIfAborted();
      const data = await catalog.get(options);
      if (disposed) throw new Error(DISPOSED);
      install(data);
      return data;
    });
    tail = run.catch(() => {});
    return run;
  };

  function lookup(id) {
    if (disposed) throw new Error(DISPOSED);
    const found = routes.get(id);
    if (!found) throw new LlmError(refusals.get(id) ?? ABSENT, 'HERMES_CATALOG_KEY');
    return found;
  }

  return {
    id: 'ib',
    /** The base URL the routes use now. */
    get baseURL() { return effectiveBaseURL; },
    owns: id => ownerOf(id) === 'ib',
    async snapshot({ refresh = false, signal } = {}) {
      let data;
      try { data = await load({ refresh, signal }); }
      catch (error) {
        if (disposed || signal?.aborted || error?.code === 'aborted') throw error;
        // The routes of the last good refresh stay registered, and so do its entries: one failed read (a 503 in a burst that the
        // retry did not outlast) neither empties the dialog nor makes every choice of this source unavailable. The status says
        // the source does not answer; the marks of what is loaded are dropped, since nothing vouches for them now.
        const groups = lastGroups ?? emptyGroups();
        if (error instanceof IbError)
          return DOWN.has(error.code) ? { status: 'down', message: 'Inference Brain antwortet nicht.', groups }
            : { status: 'error', message: 'Inference Brain hat eine unbrauchbare Antwort gegeben.', groups };
        ctx.logger?.warn?.('Inference Brain routes could not be registered.');
        return { status: 'error', message: 'Die Routen von Inference Brain konnten nicht angelegt werden.', groups };
      }
      const [roles, models] = emptyGroups();
      roles.entries = data.roles.map(item => item.entry); models.entries = data.models.map(item => item.entry);
      lastGroups = [roles, models].map(group => ({ ...group, entries: group.entries.map(({ state: _state, ...entry }) => entry) }));
      return { status: 'ok', ...(data.note ? { note: data.note } : {}), groups: [roles, models] };
    },
    routeFor: (id, effort) => {
      const row = lookup(id);
      if (effort === undefined || (effort === AUTO_EFFORT && row.auto)) return row.route;
      const selected = row.variants.get(effort);
      if (!selected) throw new LlmError(NO_EFFORT, 'HERMES_CATALOG_KEY');
      return selected;
    },
    compactRouteFor: id => lookup(id).compact,
    compactRouteForRoute(provider, model) {
      if (disposed) throw new Error(DISPOSED);
      const id = providers.get(provider);
      if (id === undefined) return undefined;
      if (model !== MODEL) throw new LlmError('The selected Inference Brain model is not registered.', 'HERMES_CATALOG_KEY');
      return routes.get(id).compact;
    },
    dispose() {
      if (disposed) return;
      disposed = true; registration?.(); releaseKeys?.();
      routes = new Map(); providers = new Map(); refusals = new Map();
    },
  };
}
