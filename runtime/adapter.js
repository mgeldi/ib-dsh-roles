import { LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { idleWatchdog, timeoutOf } from "@deepseek-ai/dsh-timeout";

/** Never allow pi-ai's collapse fallback to silently change an opt-in transcript. */
function assertTranscriptSupported(options, updates) {
  const initialTools = new Set((options.tools ?? []).filter((tool) => !tool.deferLoading).map((tool) => tool.name));
  const declared = new Set(initialTools);
  let atStart = true;
  for (const message of options.messages) {
    if (message.role === "system") {
      if (!atStart && updates?.systemPrompt !== "in-history") {
        throw new LlmError("Hermes route does not declare in-history system updates; keep the initial prompt stable or start a new conversation", "UNSUPPORTED_CONTENT");
      }
      continue;
    }
    atStart = false;
    if (message.role !== "developer") continue;
    for (const block of message.content) {
      if (block.type === "tool-removal") {
        throw new LlmError("Hermes transcript transport does not support tool removals; retain prior declarations or start a new conversation", "UNSUPPORTED_CONTENT");
      }
      if (updates?.systemPrompt !== "in-history") {
        throw new LlmError("Hermes route does not declare in-history developer updates", "UNSUPPORTED_CONTENT");
      }
      if (block.type === "tool-addition") {
        if (updates.tools !== "addition-only") {
          throw new LlmError("Hermes model does not declare in-history tool additions", "UNSUPPORTED_CONTENT");
        }
        if (declared.has(block.toolName)) {
          throw new LlmError(`Hermes addition-only transcript cannot redeclare tool "${block.toolName}"`, "UNSUPPORTED_CONTENT");
        }
        declared.add(block.toolName);
      }
    }
  }
}

/**
 * Route-owned alpha.2 extension. Public PiAiAdapter owns all native conversion,
 * replay, attachments and protocol handling; this layer only refuses lossy
 * transcript operations and enforces independent initial/ongoing deadlines.
 */
export class HermesPiAiAdapter extends PiAiAdapter {
  #profiles;

  constructor(config) {
    super(config);
    this.#profiles = config.profiles;
  }

  prepareCall(provider, model, signal) {
    const profile = this.#profiles().get(provider);
    return super.prepareCall(provider, model, signal).then((prepared) => ({
      model: prepared.model,
      stream: (options) => this.#wrapStream(options, profile, prepared.stream),
    }));
  }

  stream(options) {
    const profile = this.#profiles().get(options.provider);
    return this.#wrapStream(options, profile, (next) => super.stream(next));
  }

  #wrapStream(options, profile, stream) {
    const consumer = new AbortController();
    const signal = options.signal === undefined ? consumer.signal : AbortSignal.any([options.signal, consumer.signal]);
    // Construct the parent's lazy iterable synchronously, before the caller
    // can revise configuration. Its public stream/prepareCall seam freezes the
    // native profile snapshot here; only iterator consumption is deferred.
    const iterable = stream({ ...options, signal });
    return this.#guardedStream(options, profile, iterable, consumer, signal);
  }

  async *#guardedStream(options, profile, iterable, consumer, signal) {
    assertTranscriptSupported(options, profile?.transcriptUpdates?.get(options.model));
    if (profile?.firstTokenTimeoutMs === undefined) {
      try { yield* iterable; }
      finally { consumer.abort("Hermes stream consumer stopped"); }
      return;
    }
    const first = idleWatchdog(signal, profile.firstTokenTimeoutMs, "HERMES_FIRST_TOKEN_TIMEOUT");
    const ongoing = idleWatchdog(signal, profile.responseIdleTimeoutMs, "HERMES_RESPONSE_IDLE_TIMEOUT");
    const iterator = iterable[Symbol.asyncIterator]();
    let exhausted = false;
    let received = false;
    try {
      for (;;) {
        const result = await (received ? ongoing : first).next(iterator);
        if (result.done) { exhausted = true; return; }
        if (!received) { received = true; first[Symbol.dispose](); }
        yield result.value;
      }
    } catch (error) {
      const initialTimeout = timeoutOf(first.signal, "HERMES_FIRST_TOKEN_TIMEOUT");
      const idleTimeout = timeoutOf(ongoing.signal, "HERMES_RESPONSE_IDLE_TIMEOUT");
      if (initialTimeout || idleTimeout) {
        const timeout = initialTimeout ?? idleTimeout;
        throw new LlmError(`Hermes ${initialTimeout ? "first-token" : "inter-chunk"} timeout after ${timeout.timeoutMs}ms`, "TIMEOUT", { cause: error });
      }
      throw error;
    } finally {
      first[Symbol.dispose]();
      ongoing[Symbol.dispose]();
      consumer.abort("Hermes stream consumer stopped");
      if (!exhausted) Promise.resolve(iterator.return?.()).catch(() => {});
    }
  }
}

const INPUT_MODALITIES = new Set(["text", "image"]);

function usableInput(input) {
  return Array.isArray(input) && input.length > 0 && input.every((modality) => INPUT_MODALITIES.has(modality));
}

/**
 * A passthrough `LlmAdapter` that overlays a live context window and input
 * modalities on the inner adapter's model resolutions. Provider metadata,
 * retry policy, catalog identity, and streams otherwise delegate untouched.
 *
 * A throwing or rejecting probe, or an `undefined`/out-of-contract active
 * descriptor, keeps the inner adapter's configured context and applies the
 * optional conservative public input fallback. `probeFor` may return a
 * promise; `active` is expected not to delay a turn beyond the probe's own
 * timeout, but that is not relied upon here.
 */
export class ContextProbingAdapter extends LlmAdapter {
  #inner;
  #probeFor;
  #onContextChange;
  #fallbackInputModalities;
  /** `${provider}/${model}` → last active descriptor signature we reported,
   *  so the callback fires once per model/capability transition, not per turn. */
  #lastApplied = new Map();

  /**
   * @param inner - the wrapped adapter (the plugin's `PiAiAdapter`).
   * @param options.probeFor - `(provider) => ContextProbe | undefined` (sync or promise).
   * @param options.onContextChange - optional
   *   `(provider, model, previous, live, activeModel) => void`;
   *   `previous` is the inner model's configured contextWindow (or `undefined`
   *   when the inner supplies none) — not the last live value.
   * @param options.fallbackInputModalities - conservative public modalities
   *   while the active endpoint cannot advertise its own. This can be narrower
   *   than the inner transport's static capability superset.
   */
  constructor(inner, { probeFor, onContextChange, fallbackInputModalities } = {}) {
    super();
    this.#inner = inner;
    this.#probeFor = probeFor;
    this.#onContextChange = onContextChange;
    this.#fallbackInputModalities = usableInput(fallbackInputModalities)
      ? [...fallbackInputModalities]
      : undefined;
  }

  providerInfo(provider) {
    return this.#inner.providerInfo(provider);
  }

  providerRetryPolicy(provider) {
    return this.#inner.providerRetryPolicy(provider);
  }

  async listModels(provider) {
    const models = await this.#inner.listModels(provider);
    return Promise.all(models.map(async (model) => {
      const resolved = await this.resolveModel(provider, model.id);
      return {
        ...model,
        ...(resolved.inputModalities === undefined
          ? {}
          : { inputModalities: [...resolved.inputModalities] }),
      };
    }));
  }

  stream(options) {
    return this.#inner.stream(options);
  }

  #withInputFallback(base) {
    if (this.#fallbackInputModalities === undefined) return base;
    return { ...base, inputModalities: [...this.#fallbackInputModalities] };
  }

  async resolveModel(provider, model, signal) {
    const base = await this.#inner.resolveModel(provider, model, signal);
    return this.#overlay(base, provider, model);
  }

  async prepareCall(provider, model, signal) {
    const prepared = await this.#inner.prepareCall(provider, model, signal);
    return {
      model: await this.#overlay(prepared.model, provider, model),
      stream: prepared.stream,
    };
  }

  async #overlay(base, provider, model) {
    let probe;
    try {
      probe = (await this.#probeFor?.(provider)) ?? undefined;
    } catch {
      probe = undefined;
    }
    if (probe === undefined) return this.#withInputFallback(base);
    let active;
    try {
      active = await probe.active();
    } catch {
      active = undefined;
    }
    const live = active?.contextWindow;
    // A probe can (contract-violatingly) resolve with a non-positive-integer.
    // Only a positive integer may reach the overlay; anything else
    // keeps the configured window.
    if (!(Number.isInteger(live) && live > 0)) return this.#withInputFallback(base);
    const previous = base.context?.contextWindow;
    const inputModalities = usableInput(active.input)
      ? [...active.input]
      : this.#fallbackInputModalities === undefined
        ? base.inputModalities
        : [...this.#fallbackInputModalities];
    const key = `${provider}/${model}`;
    const signature = JSON.stringify([active.id, live, inputModalities]);
    if (this.#lastApplied.get(key) !== signature && this.#onContextChange !== undefined) {
      this.#lastApplied.set(key, signature);
      this.#onContextChange(provider, model, previous, live, active.id);
    }
    return { ...base, inputModalities, context: { ...base.context, contextWindow: live } };
  }
}
