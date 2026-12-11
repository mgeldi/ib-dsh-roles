import { createProvider } from "@earendil-works/pi-ai";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { materializeModels } from "./models.js";

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300000;
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048;
export const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024;
const MAX_REQUEST_IMAGES = 50;
const IMAGE_OFFLOAD_COUNT_QUANTUM = 10;
const REQUEST_IMAGE_BUDGET_COUNT = 20;

/**
 * `getBuiltinProviders()` shape has varied across pi-ai releases: the
 * installed 0.82.x release returns an array of provider-id strings (rc.7
 * returned provider objects); accept whatever it hands back.
 * @returns true when `route` is a pi-ai catalog provider name.
 */
function catalogHas(route) {
  const catalog = getBuiltinProviders();
  if (Array.isArray(catalog)) {
    return catalog.some((p) => (typeof p === "string" ? p : p?.id) === route);
  }
  if (catalog && typeof catalog.has === "function") return catalog.has(route);
  if (typeof catalog === "object") return Object.prototype.hasOwnProperty.call(catalog, route);
  return false;
}

/**
 * Validate configured provider routes and materialize them into resolved
 * profiles — the same shape the in-box llm-pi-ai resolves, minus catalog
 * inheritance: llm-hermes serves hand-declared OpenAI-compatible endpoints
 * only. A route pi-ai already ships belongs in the `llm-pi-ai` section.
 *
 * Plugin-only fields on each resolved profile (beyond the in-box shape):
 * `baseURL` (the probe's endpoint), the `contextProbe*` knobs, the focused
 * `disableThinking` behavior used by the internal compaction route, and
 * `hermesModel` — the Hermes catalog key this route requires on the GPU.
 * @param providers - the `llm-hermes` section's `providers` dict (or undefined).
 * @returns Map<route, resolved profile>.
 * @throws Error naming the route/model that cannot be served (the section
 *   validator — a refused write, not a silent dormant route).
 */
export function resolveHermesProfiles(providers, { protocolFor } = {}) {
  if (Array.isArray(providers)) {
    throw new Error("llm-hermes: providers is a dict keyed by route, not an array");
  }
  const resolved = new Map();
  for (const [route, source] of Object.entries(providers ?? {})) {
    if (typeof route !== "string" || route.length === 0) {
      throw new Error("llm-hermes: provider names must be non-empty");
    }
    if (source.apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(source.apiKeyEnv)) {
      throw new Error(`llm-hermes: provider "${route}" apiKeyEnv must be a shell identifier`);
    }
    if (catalogHas(route) && source.baseURL === undefined) {
      throw new Error(`llm-hermes: provider "${route}" is served by the in-box llm-pi-ai section; declare it there instead`);
    }
    if (typeof source.baseURL !== "string" || source.baseURL.length === 0) {
      throw new Error(`llm-hermes: provider "${route}" needs a baseURL (hand-declared OpenAI-compatible endpoint)`);
    }
    if (source.displayName !== undefined && (typeof source.displayName !== "string" || source.displayName.length === 0)) {
      throw new Error(`llm-hermes: provider "${route}" has an empty displayName`);
    }
    const streamIdleTimeoutMs = source.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0 || streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
      throw new Error(`llm-hermes: provider "${route}" streamIdleTimeoutMs must be a positive finite number (≤ ${MAX_TIMER_DELAY_MS}ms)`);
    }
    const firstTokenTimeoutMs = source.firstTokenTimeoutMs;
    if (firstTokenTimeoutMs !== undefined && (!Number.isFinite(firstTokenTimeoutMs) || firstTokenTimeoutMs <= 0 || firstTokenTimeoutMs > MAX_TIMER_DELAY_MS)) {
      throw new Error(`llm-hermes: provider "${route}" firstTokenTimeoutMs must be a positive finite number (≤ ${MAX_TIMER_DELAY_MS}ms)`);
    }
    const maxRequestImageBytes = source.maxRequestImageBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES;
    if (!Number.isSafeInteger(maxRequestImageBytes) || maxRequestImageBytes <= 0) {
      throw new Error(`llm-hermes: provider "${route}" maxRequestImageBytes must be a positive safe integer`);
    }
    if (maxRequestImageBytes < 4) {
      throw new Error(`llm-hermes: provider "${route}" maxRequestImageBytes must allow at least four base64 bytes`);
    }
    const requestImagePixelBudget = source.requestImagePixelBudget ?? DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET;
    if (!Number.isSafeInteger(requestImagePixelBudget) || requestImagePixelBudget <= 0) {
      throw new Error(`llm-hermes: provider "${route}" requestImagePixelBudget must be a positive safe integer`);
    }
    const requestImageMaxBytes = source.requestImageMaxBytes ?? DEFAULT_REQUEST_IMAGE_MAX_BYTES;
    if (!Number.isSafeInteger(requestImageMaxBytes) || requestImageMaxBytes <= 0) {
      throw new Error(`llm-hermes: provider "${route}" requestImageMaxBytes must be a positive safe integer`);
    }
    if (source.hermesModel !== undefined && (typeof source.hermesModel !== "string" || source.hermesModel.length === 0)) {
      throw new Error(`llm-hermes: provider "${route}" hermesModel must be a non-empty Hermes catalog key`);
    }
    const { models, configuredMaxTokens } = materializeModels(route, source);
    const displayName = source.displayName ?? route;
    const protocol = openAICompletionsApi();
    // pi-ai's chat-template branch requires a reasoning-capable transport
    // descriptor even to send literal false kwargs. Keep the public compact
    // model non-selectable, and enable that branch only on its private wire
    // descriptor. The fixed kwargs and profile reasoning: off remain decisive.
    const compactProtocol = source.disableThinking === true ? {
      stream: (model, context, options) => protocol.stream({ ...model, reasoning: true }, context, options),
      streamSimple: (model, context, options) => protocol.streamSimple({ ...model, reasoning: true }, context, options),
    } : protocol;
    resolved.set(route, {
      provider: route,
      displayName,
      baseURL: source.baseURL,
      ...(source.apiKeyEnv === undefined ? {} : { apiKeyEnv: credentialRef(source.apiKeyEnv) }),
      ...(source.disableThinking === true ? { reasoning: "off" } : {}),
      // PiAiAdapter owns a single idle interval. The route-owned wrapper
      // enforces the smaller interval after the first response chunk, while
      // this transport guard and SDK timeout allow the initial prefill.
      streamIdleTimeoutMs: Math.max(firstTokenTimeoutMs ?? streamIdleTimeoutMs, streamIdleTimeoutMs),
      ...(firstTokenTimeoutMs === undefined ? {} : {
        firstTokenTimeoutMs,
        responseIdleTimeoutMs: streamIdleTimeoutMs,
        timeoutMs: Math.max(firstTokenTimeoutMs, streamIdleTimeoutMs),
      }),
      maxRequestImageBytes,
      requestImagePixelBudget,
      maxImageBytes: requestImageMaxBytes,
      maxRequestImages: MAX_REQUEST_IMAGES,
      imageOffloadCountQuantum: IMAGE_OFFLOAD_COUNT_QUANTUM,
      requestImageBudgetCount: Math.min(REQUEST_IMAGE_BUDGET_COUNT, Math.floor(maxRequestImageBytes / 4)),
      retryPolicy: resolveRetryPolicy(source.retryPolicy, `llm-hermes: provider "${route}" retryPolicy`),
      piProvider: createProvider({
        id: route,
        name: displayName,
        baseUrl: source.baseURL,
        // pi-ai's createProvider takes `auth: ProviderAuth = { apiKey?, oauth? }`
        // and the runtime reads `provider.auth.apiKey` before honouring the
        // per-request key override — the in-box wraps its hook the same way
        // (`routeAuth`, dsh-llm-pi-ai index.js). A bare ApiKeyAuth here would
        // make every request fail "Provider is not configured".
        auth: { apiKey: harnessAuth(displayName) },
        models,
        // Host-owned route extensions use pi-ai's public protocol seam. An
        // absent callback preserves every existing route and compact flag.
        api: protocolFor?.(route, source, compactProtocol) ?? compactProtocol,
      }),
      configuredMaxTokens,
      transcriptUpdates: new Map(source.models
        .filter((model) => model.transcriptUpdates !== undefined)
        .map((model) => [model.id, { ...model.transcriptUpdates }])),
      // dsh 0.1.5 reads `profile.modelErrors.get(model)` in `PiAiAdapter.modelOf`
      // to keep a route with a broken model visible in settings instead of
      // dropping the whole provider. This resolver refuses an unserviceable
      // route outright, so no model is ever dormant-with-error; the map is
      // always empty, mirroring the in-box no-catalog default.
      modelErrors: new Map(),
      ...(source.hermesModel === undefined ? {} : { hermesModel: source.hermesModel }),
      contextProbe: source.contextProbe ?? true,
      contextProbeTtlSec: source.contextProbeTtlSec ?? 0,
      contextProbeFailTtlSec: source.contextProbeFailTtlSec ?? 1,
      contextProbeTimeoutMs: source.contextProbeTimeoutMs ?? 2500,
    });
  }
  return resolved;
}

/**
 * An `ApiKeyAuth` hook (same body as the in-box `harnessApiKeyAuth`): a
 * keyless local server — configured means "has an env key or ambient key",
 * not configured resolves to empty auth. Callers must wrap it in the
 * `ProviderAuth` table as `{ apiKey: harnessAuth(name) }`.
 */
function harnessAuth(name) {
  return {
    name,
    resolve: ({ credential }) =>
      Promise.resolve({
        auth: credential?.key === undefined ? {} : { apiKey: credential.key },
        source: name,
      }),
  };
}
