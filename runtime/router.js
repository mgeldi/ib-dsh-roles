import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { CONTROL_UNAVAILABLE, HermesControlError, isReady, servedModel } from "./control.js";

/**
 * Route-driven model switching for a single-GPU Hermes deployment.
 *
 * One GPU serves one model, so a route that names a `hermesModel` is a promise
 * about which model must be loaded when its requests go out. The router keeps
 * that promise: before a request is dispatched it reads the supervisor's
 * status, switches if the wrong model is served, and waits for ready.
 *
 * A generation lease spans the entire stream, so a later route cannot switch
 * the model while an earlier request is still generating. Same-model streams
 * may overlap; a queued different model goes before later arrivals.
 *
 * The wait happens before the HTTP request is opened, so a stream idle timeout
 * never observes it: a switch looks like a slow first token.
 */

const STATUS_CACHE_MS = 1000;

export class HermesRouter {
  #control;
  #modelKeys;
  #readyTimeoutMs;
  #pollIntervalMs;
  #logger;
  /** The active generation cohort, including unkeyed passthrough streams. */
  #active;
  /** FIFO requests waiting for a cohort that can serve them safely. */
  #waiters = [];
  #status;
  #statusAt = 0;
  #unavailableReported = false;

  /**
   * @param options.control - HermesControl instance.
   * @param options.modelKeys - Map<route, hermes model key> for routed routes.
   * @param options.readyTimeoutMs - how long a switch may take to serve.
   * @param options.pollIntervalMs - status poll cadence while waiting.
   * @param options.logger - `{ info, warn }`.
   */
  constructor({ control, modelKeys, readyTimeoutMs = 300000, pollIntervalMs = 500, logger }) {
    this.#control = control;
    this.#modelKeys = modelKeys ?? new Map();
    this.#readyTimeoutMs = readyTimeoutMs;
    this.#pollIntervalMs = pollIntervalMs;
    this.#logger = logger ?? { info: () => {}, warn: () => {} };
  }

  modelKeyFor(provider) {
    return this.#modelKeys.get(provider);
  }

  replaceModelKeys(modelKeys) {
    this.#modelKeys = modelKeys ?? new Map();
    this.#status = undefined;
  }

  /**
   * The model Hermes currently serves, cached briefly so per-turn model
   * resolution does not poll the socket on every call. `undefined` when the
   * supervisor cannot be reached.
   */
  async servedModelKey(signal) {
    const now = Date.now();
    if (this.#status !== undefined && now - this.#statusAt < STATUS_CACHE_MS) {
      return servedModel(this.#status);
    }
    try {
      const status = await this.#control.status(signal);
      this.#status = status;
      this.#statusAt = now;
      return servedModel(status);
    } catch (error) {
      this.#reportUnavailable(error);
      return undefined;
    }
  }

  /**
   * Ensure one route without opening a stream. The short lease keeps direct
   * callers from switching while another route has an active generation.
   */
  async ensure(provider, signal) {
    const release = await this.leaseStream(provider, signal);
    release();
  }

  /**
   * Acquire one generation lease and ensure its captured model key. The caller
   * releases it after the async iterator closes. A route without a model key
   * takes an agnostic lease: no supervisor call, but it blocks later switches.
   * The adapter supplies its generation's route snapshot; omitted snapshots
   * keep direct router callers using the current table at acquisition time.
   * An explicit snapshot with modelKey undefined stays unkeyed after edits.
   */
  async leaseStream(provider, signal, routeSnapshot) {
    const wanted = routeSnapshot === undefined ? this.modelKeyFor(provider) : routeSnapshot.modelKey;
    const lease = await this.#enter(wanted, signal);
    try {
      if (lease.first && wanted !== undefined) await this.#ensureNow(provider, wanted, signal);
      if (signal?.aborted) throw new HermesControlError("aborted before model dispatch", "ABORTED");
      if (lease.first) {
        lease.group.ready = true;
        this.#drain();
      }
      return lease.release;
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  #abortError() {
    return new HermesControlError("aborted while waiting for a generation lease", "ABORTED");
  }

  #compatible(group, wanted) {
    // An agnostic cohort cannot admit a routed request: that request might
    // switch the GPU while an unkeyed stream is still using its current model.
    return group.wanted === undefined ? wanted === undefined : wanted === group.wanted || wanted === undefined;
  }

  #lease(group, first) {
    group.count += 1;
    let released = false;
    return {
      group,
      first,
      release: () => {
        if (released) return;
        released = true;
        group.count -= 1;
        if (group.count === 0 && this.#active === group) {
          this.#active = undefined;
          this.#drain();
        }
      },
    };
  }

  #enter(wanted, signal) {
    if (signal?.aborted) return Promise.reject(this.#abortError());
    if (this.#active === undefined && this.#waiters.length === 0) {
      const group = { wanted, count: 0, ready: false };
      this.#active = group;
      return Promise.resolve(this.#lease(group, true));
    }
    if (this.#active?.ready && this.#waiters.length === 0 && this.#compatible(this.#active, wanted)) {
      return Promise.resolve(this.#lease(this.#active, false));
    }
    return new Promise((resolve, reject) => {
      const waiter = { wanted, signal, resolve, reject };
      waiter.abort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index < 0) return;
        this.#waiters.splice(index, 1);
        signal.removeEventListener("abort", waiter.abort);
        reject(this.#abortError());
        this.#drain();
      };
      signal?.addEventListener("abort", waiter.abort, { once: true });
      this.#waiters.push(waiter);
      if (signal?.aborted) waiter.abort();
    });
  }

  #drain() {
    if (this.#active === undefined && this.#waiters.length > 0) {
      const first = this.#waiters[0];
      this.#active = { wanted: first.wanted, count: 0, ready: false };
      this.#grant(this.#waiters.shift(), this.#active, true);
    }
    // During the first ensure, no other stream enters this cohort. In
    // particular, an agnostic stream cannot start ahead of its model switch.
    while (this.#active?.ready && this.#waiters.length > 0 && this.#compatible(this.#active, this.#waiters[0].wanted)) {
      this.#grant(this.#waiters.shift(), this.#active, false);
    }
  }

  #grant(waiter, group, first) {
    waiter.signal?.removeEventListener("abort", waiter.abort);
    waiter.resolve(this.#lease(group, first));
  }

  async #ensureNow(provider, wanted, signal) {
    this.#status = undefined;
    let status;
    try {
      status = await this.#control.status(signal);
    } catch (error) {
      this.#reportUnavailable(error);
      return;
    }
    this.#status = status;
    this.#statusAt = Date.now();
    if (servedModel(status) === wanted && isReady(status)) return;

    if (servedModel(status) !== wanted || status?.startup?.state === "unavailable") {
      this.#logger.info(`llm-hermes: route ${provider} needs ${wanted}; switching from ${servedModel(status) ?? "nothing"}`);
      await this.#control.switchModel(wanted, signal);
    }
    await this.#waitForReady(wanted, signal);
  }

  async #waitForReady(wanted, signal) {
    const deadline = Date.now() + this.#readyTimeoutMs;
    let last;
    for (;;) {
      if (signal?.aborted) throw new HermesControlError("aborted while waiting for a model switch", "ABORTED");
      let status;
      try {
        status = await this.#control.status(signal);
      } catch (error) {
        if (error?.code === "ABORTED") throw error;
        status = undefined;
      }
      if (status !== undefined) {
        this.#status = status;
        this.#statusAt = Date.now();
        last = status;
        if (servedModel(status) === wanted && isReady(status)) {
          this.#logger.info(`llm-hermes: ${wanted} ready (${status.startup?.ready_ms ?? "?"}ms)`);
          return;
        }
      }
      if (Date.now() >= deadline) {
        throw new HermesControlError(
          `hermes did not serve ${wanted} within ${this.#readyTimeoutMs}ms (model=${servedModel(last) ?? "unknown"} state=${last?.startup?.state ?? "unknown"})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, this.#pollIntervalMs));
    }
  }

  #reportUnavailable(error) {
    if (error?.code !== CONTROL_UNAVAILABLE) {
      this.#logger.warn(`llm-hermes: hermes control unreachable: ${error?.message ?? error}`);
      return;
    }
    // A stopped daemon is a normal state; say so once instead of per turn.
    if (this.#unavailableReported) return;
    this.#unavailableReported = true;
    this.#logger.warn(`llm-hermes: hermes control socket ${this.#control.socketPath} is not answering; routes dispatch without switching`);
  }
}

/**
 * Wraps an adapter so every dispatch is preceded by the route's model being
 * loaded. The gate lives in `stream()` rather than `prepareCall()` because a
 * prepared call can be built well before it is dispatched, and only the moment
 * of dispatch says which model must be on the GPU.
 */
export class HermesRoutingAdapter extends LlmAdapter {
  #inner;
  #router;

  constructor(inner, { router }) {
    super();
    this.#inner = inner;
    this.#router = router;
  }

  providerInfo(provider) {
    return this.#inner.providerInfo(provider);
  }

  providerRetryPolicy(provider) {
    return this.#inner.providerRetryPolicy(provider);
  }

  imageRequestPricing(provider, model) {
    return this.#inner.imageRequestPricing?.(provider, model);
  }

  listModels(provider) {
    return this.#inner.listModels(provider);
  }

  resolveModel(provider, model, signal) {
    // Deliberately no gate: model resolution also serves the settings UI, and
    // listing models must never move a 27B model on and off the GPU.
    return this.#inner.resolveModel(provider, model, signal);
  }

  async prepareCall(provider, model, signal) {
    const routeSnapshot = this.#captureRoute(provider);
    const prepared = await this.#inner.prepareCall(provider, model, signal);
    return {
      model: prepared.model,
      stream: (options) => this.#leasedStream(options, () => prepared.stream(options), routeSnapshot),
    };
  }

  stream(options) {
    const routeSnapshot = this.#captureRoute(options.provider);
    // Capture the native adapter generation immediately; its iterator remains
    // lazy, so transport timers/network do not start while waiting for the GPU.
    const stream = this.#inner.stream(options);
    return this.#leasedStream(options, () => stream, routeSnapshot);
  }

  #captureRoute(provider) {
    return Object.freeze({ modelKey: this.#router.modelKeyFor?.(provider) });
  }

  #leasedStream(options, createStream, routeSnapshot) {
    const router = this.#router;
    return (async function* stream() {
      const release = await router.leaseStream(options.provider, options.signal, routeSnapshot);
      try {
        yield* createStream();
      } finally {
        release();
      }
    })();
  }
}
