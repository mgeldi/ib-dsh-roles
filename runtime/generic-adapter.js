// The native DSH picker has one stable entry for Inference Brain.
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { isReady, servedModel } from './control.js';
import { FALLBACK_BASE_URL, IbPiAiAdapter, wireProtocol } from './ib-transport.js';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from './models.js';
import { resolveHermesProfiles } from './resolver.js';

export const GENERIC_PROVIDER = 'hermesbrain';
const GENERIC_MODEL = 'hermes-brain';
const LABEL = 'Inference Brain';

export class GenericIbAdapter extends LlmAdapter {
  constructor({ catalog, control, router, baseURL, resolveApiKey, resolveAttachments }) {
    super();
    this.catalog = catalog;
    this.control = control;
    this.router = router;
    this.baseURL = baseURL;
    this.resolveApiKey = resolveApiKey;
    this.resolveAttachments = resolveAttachments;
  }

  providerInfo(provider) {
    return { id: provider, name: LABEL };
  }

  async listModels(provider) {
    const active = await this.#active();
    return [{ provider, id: GENERIC_MODEL, name: LABEL, inputModalities: [...(active?.model?.input ?? ['text'])] }];
  }

  async resolveModel(provider, model, signal) {
    const active = await this.#active({ signal });
    return this.#native(active).resolveModel(provider, model, signal);
  }

  async prepareCall(provider, model, signal) {
    const active = await this.#active({ refresh: true, signal });
    const call = await this.#native(active).prepareCall(provider, model, signal);
    return { model: call.model, stream: options => this.#underLease(options, active, call.stream) };
  }

  async *stream(options) {
    const call = await this.prepareCall(options.provider, options.model, options.signal);
    yield* call.stream(options);
  }

  async #active(options) {
    try {
      const current = await this.catalog.get(options);
      const model = current.models.find(({ entry }) => entry.state === 'loaded');
      return { model, baseURL: this.baseURL ?? current.baseURL };
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      return undefined;
    }
  }

  #native(active) {
    const model = active?.model;
    const contextWindow = model?.entry.context ?? DEFAULT_CONTEXT_WINDOW;
    const profiles = resolveHermesProfiles({
      [GENERIC_PROVIDER]: {
        baseURL: active?.baseURL ?? this.baseURL ?? FALLBACK_BASE_URL,
        displayName: LABEL,
        models: [{ id: GENERIC_MODEL, name: LABEL, input: model?.input ?? ['text'], contextWindow,
          maxTokens: Math.min(DEFAULT_MAX_TOKENS, Math.max(1, Math.floor(contextWindow / 4))) }],
      },
    }, { protocolFor: (_provider, _profile, protocol) => model === undefined ? protocol
      : wireProtocol(protocol, { key: model.key, wire: model.key }, {
        servedModelKey: async signal => {
          const status = await this.control.status(signal).catch(() => undefined);
          return isReady(status) ? servedModel(status) : undefined;
        },
      }) });
    return new IbPiAiAdapter({ profiles: () => profiles,
      resolveApiKey: this.resolveApiKey, resolveAttachments: this.resolveAttachments });
  }

  async *#underLease(options, active, stream) {
    if (active?.model === undefined || active.baseURL === undefined)
      throw new LlmError('Select an Orchestrator in Roles or start a model in Inference Brain.', 'HERMES_CATALOG_KEY');
    // This route uses the loaded model. A prepared call must never switch it
    // back after a newer selection loaded a different model.
    const release = await this.router.leaseStream(options.provider, options.signal, {});
    try { yield* stream(options); }
    finally { release(); }
  }
}
