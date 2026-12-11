// Source "cloud" (design 3.3): the endpoints declared in model-endpoints.yaml, outside Inference Brain.
// Every declared model is an owned alias route (`hermesbrain-role-cloud-<sha256(selection id)>` and its -compact sibling,
// model id `hermes-brain`) behind the stock PiAiAdapter, never the lease adapter, so an endpoint never touches the GPU
// cohort. The real model id only ever appears on the wire. A key is never in the file or in a snapshot.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { yaml, launchEnvironmentOf, assertUsableApiKey, LlmError, resolveImageAttachmentAccess, PiAiAdapter, createProvider,
  getSupportedThinkingLevels, anthropicMessagesApi, openAICompletionsApi, anthropicProvider, resolveHermesProfiles } from '../dsh/sdk.js';
import { parseSelectionId } from '../selection-id.js';
import { DEFAULT_EFFORTS, EndpointsFileError, parseEndpointsFile } from './endpoints-file.js';
import { assertSource } from './source.js';

const SOURCE_ID = 'cloud';
const MODEL = 'hermes-brain';   // the alias identity inside dsh and pi-ai
const DEFAULT_KEY_REF = 'ANTHROPIC_API_KEY';   // an anthropic-messages endpoint that names no apiKeyRef
const KEYLESS = 'unused';   // nonsecret transport sentinel for an openai-completions endpoint without apiKeyRef (a local server)
const FALLBACK_MAX_OUTPUT = 32768;
const PI_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];   // every level a pi-ai map decides; `off` is never offered for a reasoning model

/** The provider id of a selection id's route; the formula of the retired cloud.js, so saved conversations keep resolving. */
export const endpointProvider = selectionId => 'hermesbrain-role-cloud-' + createHash('sha256').update(selectionId).digest('hex');

/** Replaces the model id on the wire; dsh and pi-ai identity stay the owned alias. */
function wireProtocol(protocol, wireId) {
  const optionsFor = options => ({ ...options, onPayload: async (payload, model) => {
    const previous = await options?.onPayload?.(payload, model);
    return { ...(previous ?? payload), model: wireId };
  } });
  return {
    stream: (model, context, options) => protocol.stream(model, context, optionsFor(options)),
    streamSimple: (model, context, options) => protocol.streamSimple(model, context, optionsFor(options)),
  };
}

/** The key is presented per request only: no ambient env discovery, no stored login. */
function keyAuth(name) {
  return { apiKey: { name, resolve: ({ credential }) => Promise.resolve({
    auth: credential?.key === undefined ? {} : { apiKey: credential.key }, source: name }) } };
}

/** Exact saved selections stay resolvable; the native picker keeps its one generic entry. */
class EndpointAdapter extends PiAiAdapter {
  listModels() { return Promise.resolve([]); }
}

/** What the protocol and the installed catalog say about one declared model; undefined (with a problem) when it cannot be served. */
function factsOf(endpoint, model, where, catalog, bad) {
  if (endpoint.protocol === 'openai-completions') {
    // A model that names an effort reasons: its levels are the declared ones (canonical, lowest first) or the default list.
    // A model without one stays non-reasoning: `off` is the only level and nothing is sent for it.
    const levels = model.reasoningEffort === undefined ? ['off'] : model.efforts ?? DEFAULT_EFFORTS;
    return { baseURL: endpoint.baseURL, input: model.vision ? ['text', 'image'] : ['text'], contextWindow: model.context,
      maxTokens: model.maxOutput ?? Math.max(1, Math.min(FALLBACK_MAX_OUTPUT, Math.floor(model.context / 4))), levels };
  }
  // Capability facts (window, modalities, reasoning levels, compat) stay the installed catalog's unless the file states them.
  const real = catalog().find(candidate => candidate.id === model.model && candidate.api === 'anthropic-messages');
  if (!real) return bad(`${where}.model`, 'ist kein anthropic-messages-Modell des installierten Katalogs');
  const levels = getSupportedThinkingLevels(real);
  if (model.reasoningEffort !== undefined && !levels.includes(model.reasoningEffort))
    return bad(`${where}.reasoningEffort`, `${model.model} unterstützt nur ${levels.join(', ')}`);
  const catalogInput = real.input.filter(modality => modality === 'text' || modality === 'image');
  if (model.vision === true && !catalogInput.includes('image')) return bad(`${where}.vision`, `${model.model} nimmt keine Bilder an`);
  const input = model.vision === false ? catalogInput.filter(modality => modality !== 'image') : catalogInput;
  if (!input.length) return bad(`${where}.model`, `${model.model} hat keine nutzbare Eingabe`);
  const contextWindow = model.context ?? real.contextWindow, maxTokens = model.maxOutput ?? real.maxTokens;
  if (maxTokens > contextWindow) return bad(`${where}.maxOutput`, 'darf nicht größer als das Kontextfenster sein');
  return { real, baseURL: endpoint.baseURL ?? real.baseUrl, input, contextWindow, maxTokens, levels };
}

/** The dsh profile of one route id of a declared model. `level` is the reasoning effort that route carries. */
function profileOf(endpoint, model, facts, id, level, ref) {
  const declared = { [id]: { baseURL: facts.baseURL, displayName: endpoint.label, contextProbe: false, ...(ref === undefined ? {} : { apiKeyEnv: ref }),
    models: [{ id: MODEL, name: model.label, input: facts.input, contextWindow: facts.contextWindow, maxTokens: facts.maxTokens }] } };
  const { real } = facts;
  // openai-completions without an effort: the profile the resolver builds for a hand-declared endpoint, plus the wire-model rewrite.
  if (!real && model.reasoningEffort === undefined)
    return resolveHermesProfiles(declared, { protocolFor: (_route, _source, protocol) => wireProtocol(protocol, model.model) }).get(id);
  // openai-completions with an effort: the same resolver profile, but the alias reasons and its own provider carries the
  // level map. Every level is decided here: the offered levels map to themselves, all others and `off` to null, so the
  // wire sends `reasoning_effort` for a level that was offered and never sends one for `off`.
  if (!real) return { ...resolveHermesProfiles(declared).get(id), configuredMaxTokens: new Map([[MODEL, facts.maxTokens]]),
    reasoning: level,
    piProvider: createProvider({ id, name: endpoint.label, baseUrl: facts.baseURL, auth: keyAuth(endpoint.label),
      models: [{ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, id: MODEL, name: model.label, api: 'openai-completions',
        provider: id, baseUrl: facts.baseURL, input: facts.input, contextWindow: facts.contextWindow, maxTokens: facts.maxTokens,
        reasoning: true, compat: { supportsDeveloperRole: false },
        thinkingLevelMap: Object.fromEntries(PI_LEVELS.map(candidate =>
          [candidate, candidate !== 'off' && facts.levels.includes(candidate) ? candidate : null])) }],
      api: wireProtocol(openAICompletionsApi(), model.model) }) };
  // anthropic-messages: the resolver supplies every non-protocol field; only the transport and the reasoning facts it cannot express are replaced.
  const alias = { ...structuredClone(real), id: MODEL, provider: id, name: model.label, baseUrl: facts.baseURL,
    input: facts.input, contextWindow: facts.contextWindow, maxTokens: facts.maxTokens };
  return { ...resolveHermesProfiles(declared).get(id), configuredMaxTokens: new Map([[MODEL, facts.maxTokens]]),
    ...(real.reasoning && level !== undefined ? { reasoning: level } : {}),
    piProvider: createProvider({ id, name: endpoint.label, baseUrl: facts.baseURL, auth: keyAuth(endpoint.label), models: [alias],
      api: wireProtocol(anthropicMessagesApi(), model.model) }) };
}

/** Routes and profiles of a validated file. Throws EndpointsFileError when the installed catalog cannot serve a declared model. */
function buildSet(file) {
  const problems = [], records = new Map(), profiles = new Map(), byProvider = new Map();
  const bad = (path, reason) => { problems.push({ path, reason }); };
  let models;
  const catalog = () => (models ??= anthropicProvider().getModels());
  file.endpoints.forEach((endpoint, i) => endpoint.models.forEach((model, j) => {
    const facts = factsOf(endpoint, model, `endpoints[${i}].models[${j}]`, catalog, bad);
    if (!facts) return;
    const key = `${SOURCE_ID}:${model.id}`, provider = endpointProvider(key), compactProvider = provider + '-compact';
    const ref = endpoint.apiKeyRef ?? (facts.real ? DEFAULT_KEY_REF : undefined);
    // Compaction never thinks at the Orchestrator's level: off when the model allows it, else its lowest level.
    const compactLevel = facts.levels[0] ?? 'off';
    // A model reasons when the installed catalog says so (anthropic-messages) or when the file declares an effort (openai-completions).
    const reasoning = facts.real ? facts.real.reasoning : model.reasoningEffort !== undefined;
    const effortOf = level => (reasoning && level !== undefined ? { reasoningEffort: level } : {});
    profiles.set(provider, profileOf(endpoint, model, facts, provider, model.reasoningEffort, ref));
    profiles.set(compactProvider, profileOf(endpoint, model, facts, compactProvider, compactLevel, ref));
    const record = Object.freeze({ key, label: model.label, ref, slots: Object.freeze([...model.slots]), context: facts.contextWindow,
      vision: facts.input.includes('image'), provider,
      ...(reasoning ? { efforts: Object.freeze([...facts.levels]) } : {}),
      ...(model.reasoningEffort === undefined ? {} : { defaultEffort: model.reasoningEffort }),
      route: Object.freeze({ provider, model: MODEL, ...effortOf(model.reasoningEffort) }),
      compact: Object.freeze({ provider: compactProvider, model: MODEL, ...effortOf(compactLevel) }) });
    records.set(key, record); byProvider.set(provider, record); byProvider.set(compactProvider, record);
  }));
  if (problems.length) throw new EndpointsFileError(problems);
  return { records, profiles, byProvider };
}

const EMPTY = Object.freeze({ records: new Map(), profiles: new Map(), byProvider: new Map() });

/**
 * @param ctx   the plugin's context (llm, credentials, launch environment)
 * @param {{file: string}} options   the declaration file; it may be absent (an empty source)
 * @returns {Promise<ModelSource>}   resolves once the file has been read, so the routes of a saved selection exist from the start
 */
export async function createEndpointsSource(ctx, { file }) {
  const name = basename(file);
  let live = EMPTY, outcome = { status: 'ok' }, stamp, registration, loading, disposed = false;
  const adapter = new EndpointAdapter({ profiles: () => live.profiles,
    resolveApiKey: async (_provider, profile) => {
      const ref = profile.apiKeyEnv;
      if (ref === undefined) return KEYLESS;
      const value = await credentialOf(ref);
      if (!value) throw new LlmError(`The credential ${ref} of the declared endpoint "${profile.displayName}" is unavailable.`, 'MISSING_CREDENTIAL');
      return assertUsableApiKey(value, 'inference-brain-roles', ref);
    },
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments,
      hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath), ref) });

  async function credentialOf(ref) {
    const credentials = ctx.get('credentials');
    return credentials ? (await credentials.resolve(ref))?.value : launchEnvironmentOf(ctx).get(ref)?.value;
  }
  /** Whether a credential resolves; the value stays inside credentialOf. */
  const hasCredential = async ref => { try { return (await credentialOf(ref))?.length > 0; } catch { return false; } };

  function publish(next) {
    const previous = live;
    live = next;   // a new profile table: the adapter rebuilds its models on the next request, requests in flight keep theirs
    try {
      const providers = [...next.profiles.keys()];
      if (providers.length === 0) { registration?.(); registration = undefined; }
      else if (registration) registration.replace(providers);
      else registration = ctx.llm.registerAdapter(providers, adapter);
    } catch (error) { live = previous; throw error; }
  }

  /** Reads the file when its modification time or size changed. A broken file keeps the routes of the last good one. */
  async function reload() {
    let current = 'absent', content;
    try {
      const info = await stat(file);
      current = `${info.mtimeMs}:${info.size}`;
      if (current !== stamp) content = await readFile(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        stamp = undefined;   // the next forced refresh reads again, whatever the file looks like then
        outcome = { status: 'error', message: `${name} kann nicht gelesen werden (${error?.code ?? 'unbekannter Fehler'}).` };
        return;
      }
      current = 'absent'; content = undefined;
    }
    if (current === stamp) return;
    stamp = current;
    try {
      publish(content === undefined ? EMPTY : buildSet(parseEndpointsFile(content, yaml)));
      outcome = { status: 'ok' };
    } catch (error) {
      if (error instanceof EndpointsFileError) outcome = { status: 'error', message: `${name} enthält einen Fehler: ${error.message}.` };
      else {
        ctx.logger?.warn(`${name}: ${error?.code ?? error?.message ?? 'load failed'}`);
        outcome = { status: 'error', message: `${name} kann nicht geladen werden.` };
      }
    }
  }
  /** Concurrent forced refreshes share one read. */
  const refresh = () => (loading ??= reload().finally(() => { loading = undefined; }));

  const alive = () => { if (disposed) throw new Error('The endpoints source is disposed.'); };
  const recordOf = key => {
    alive();
    const record = live.records.get(key);
    if (!record) throw new LlmError(`The selected endpoint is not declared in ${name}; choose a replacement explicitly.`, 'HERMES_CATALOG_KEY');
    return record;
  };
  const entryOf = (record, present) => {
    const missing = record.ref !== undefined && !present.get(record.ref);
    return { id: record.key, kind: 'endpoint', label: record.label, context: record.context, vision: record.vision, engine: 'api',
      slots: [...record.slots], selectable: !missing, ...(missing ? { reason: 'missing-key', keyRef: record.ref } : {}),
      ...(record.efforts === undefined ? {} : { efforts: [...record.efforts] }),
      ...(record.defaultEffort === undefined ? {} : { defaultEffort: record.defaultEffort }) };
  };

  await refresh();
  return assertSource({
    id: SOURCE_ID,
    owns: selectionId => parseSelectionId(selectionId)?.source === SOURCE_ID,
    async snapshot({ refresh: force = false, signal } = {}) {
      signal?.throwIfAborted();
      alive();
      if (force) await refresh();
      const records = [...live.records.values()], present = new Map();
      await Promise.all([...new Set(records.map(record => record.ref).filter(Boolean))].map(async ref => present.set(ref, await hasCredential(ref))));
      signal?.throwIfAborted();
      return { ...outcome, groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: records.map(record => entryOf(record, present)) }] };
    },
    // Without an effort the file's default route answers; with one, only a frozen route that carries it, never a substitution.
    routeFor: (key, effort) => {
      const record = recordOf(key);
      if (effort === undefined) return record.route;
      if (!record.efforts?.includes(effort))
        throw new LlmError('The selected reasoning level is not offered by this endpoint; choose another explicitly.', 'HERMES_CATALOG_KEY');
      return Object.freeze({ provider: record.provider, model: MODEL, reasoningEffort: effort });
    },
    compactRouteFor: key => recordOf(key).compact,
    /** The compact sibling of an owned alias; undefined for every other provider. */
    compactRouteForRoute(provider, model) {
      alive();
      const record = live.byProvider.get(provider);
      if (!record) return undefined;
      if (model !== MODEL) throw new LlmError('The selected endpoint model is not registered.', 'HERMES_CATALOG_KEY');
      return record.compact;
    },
    dispose() {
      if (disposed) return;
      disposed = true; registration?.(); registration = undefined; live = EMPTY;
    },
  });
}
