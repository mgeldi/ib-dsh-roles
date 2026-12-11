// The same IB wire contract applies to the generic route and saved role routes.
import { LlmError } from '@deepseek-ai/dsh-llm';
import { effortOnWire } from '../sources/ib-efforts.js';
import { projectLeadingSystemPrompt } from '../sources/leading-system-prompt.js';
import { HermesPiAiAdapter } from './adapter.js';

export const FALLBACK_BASE_URL = 'http://127.0.0.1:8081/v1';

/** Recheck the served model before dispatch and preserve the selection's wire alias. */
export function wireProtocol(protocol, { key, wire, effort }, router) {
  const optionsFor = options => ({ ...options, onPayload: async (payload, model) => {
    if (await router.servedModelKey(options?.signal) !== key)
      throw new LlmError('Inference Brain could not confirm the selected model before dispatch.', 'HERMES_MODEL_IDENTITY');
    const previous = await options?.onPayload?.(payload, model);
    return { ...(previous ?? payload), model: wire,
      ...(effort === undefined ? {} : { reasoning_effort: effortOnWire(effort) }) };
  } });
  return {
    stream: (model, context, options) => protocol.stream(model, context, optionsFor(options)),
    streamSimple: (model, context, options) => protocol.streamSimple(model, context, optionsFor(options)),
  };
}

/** IB reads one leading system prompt. Project DSH's attributed updates before the transport guard. */
export class IbPiAiAdapter extends HermesPiAiAdapter {
  stream(options) {
    return super.stream(projectLeadingSystemPrompt(options));
  }

  async prepareCall(provider, model, signal) {
    const prepared = await super.prepareCall(provider, model, signal);
    return { ...prepared, stream: options => prepared.stream(projectLeadingSystemPrompt(options)) };
  }
}
