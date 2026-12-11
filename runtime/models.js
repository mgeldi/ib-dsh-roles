/**
 * Hand-declared-route model materialization for llm-hermes.
 *
 * Mirrors the in-box llm-pi-ai `resolveRouteModels` semantics for the subset
 * this plugin serves: hand-declared OpenAI-compatible routes (the hermes-brain
 * llama.cpp endpoint) with per-model `name`/`input`/`contextWindow`/
 * `maxTokens` over route-level defaults. No catalog inheritance or selectable
 * reasoning efforts are needed. A focused compact-route switch preserves the
 * reasoning-free chat-template settings that route previously carried under
 * `llm-pi-ai`. Unlike the in-box, an explicit empty `input` list is rejected
 * rather than inherited.
 *
 * Zero dependencies: `node --test` runs here without any package install.
 */

export const MODALITIES = Object.freeze(["text", "image"]);
export const DEFAULT_INPUT = Object.freeze(["text"]);
export const DEFAULT_CONTEXT_WINDOW = 262144;
export const DEFAULT_MAX_TOKENS = 32768;
export const NO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** Explicit protocol declaration, never inferred from a model name or endpoint. */
export function transcriptUpdateCompat(provider, id, updates) {
  if (updates === undefined) return undefined;
  if (updates === null || typeof updates !== "object" || Array.isArray(updates)
    || Object.keys(updates).some((key) => key !== "systemPrompt" && key !== "tools")
    || updates.systemPrompt !== "in-history"
    || (updates.tools !== undefined && updates.tools !== "addition-only")) {
    throw new Error(`llm-hermes: provider "${provider}" model "${id}" transcriptUpdates must declare systemPrompt: in-history and optional tools: addition-only; removals/redefinitions are unsupported`);
  }
  return {
    supportsMidConvoSystemMessages: true,
    supportsMidConvoToolAdditions: updates.tools === "addition-only",
  };
}

function checkModalities(provider, label, input) {
  if (!Array.isArray(input) || input.length === 0 || !input.every((m) => MODALITIES.includes(m))) {
    throw new Error(`llm-hermes: provider "${provider}" ${label} input must be a non-empty subset of ${MODALITIES.join("/")}`);
  }
}

/**
 * Materialize one route's model list.
 * @param provider - route name (e.g. `hermesbrain`).
 * @param source - the configured route (from the `llm-hermes` section);
 *   expected to carry a non-empty `baseURL` (validated by the route-level
 *   resolver); a missing one is passed through as `undefined` today.
 * @returns `{ models, configuredMaxTokens }` — pi-ai model entries and the
 *   explicitly configured per-model caps (the in-box calls these the
 *   request caps; this plugin keeps maxTokens manual).
 */
export function materializeModels(provider, source) {
  if (source?.transcriptUpdates !== undefined) {
    throw new Error(`llm-hermes: provider "${provider}" transcriptUpdates belongs to an exact model entry, never a whole route`);
  }
  const models = source?.models;
  if (models === undefined || !Array.isArray(models) || models.length === 0) {
    throw new Error(`llm-hermes: provider "${provider}" must declare a non-empty models list`);
  }
  const defaultInput = source.defaultInput ?? DEFAULT_INPUT;
  checkModalities(provider, `defaultInput ${JSON.stringify(defaultInput)}: `, defaultInput);
  const compactCompat = source.disableThinking === true
    ? {
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
        thinkingFormat: "chat-template",
        chatTemplateKwargs: { enable_thinking: false, preserve_thinking: false },
      }
    : undefined;
  const configuredMaxTokens = new Map();
  const seen = new Set();
  const materialized = [];
  for (const [index, entry] of models.entries()) {
    if (entry === null || typeof entry !== "object") {
      throw new Error(`llm-hermes: provider "${provider}" models[${index}] must be an object`);
    }
    const id = entry.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new Error(`llm-hermes: provider "${provider}" models[${index}] needs a non-empty id`);
    }
    if (seen.has(id)) {
      throw new Error(`llm-hermes: provider "${provider}" lists model "${id}" more than once`);
    }
    seen.add(id);
    if (entry.api !== undefined && entry.api !== "openai-completions") {
      throw new Error(`llm-hermes: provider "${provider}" model "${id}" names api "${entry.api}"; llm-hermes serves openai-completions endpoints only`);
    }
    const contextWindow = entry.contextWindow ?? source.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW;
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
      throw new Error(`llm-hermes: provider "${provider}" model "${id}" contextWindow must be a positive integer`);
    }
    const maxTokens = entry.maxTokens ?? source.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
    if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
      throw new Error(`llm-hermes: provider "${provider}" model "${id}" maxTokens must be a positive integer`);
    }
    const rawInput = entry.input === undefined ? defaultInput : entry.input;
    checkModalities(provider, `model "${id}" `, rawInput);
    const input = [...rawInput];
    const updateCompat = transcriptUpdateCompat(provider, id, entry.transcriptUpdates);
    const compat = compactCompat === undefined && updateCompat === undefined
      ? undefined
      : { ...compactCompat, ...updateCompat };
    if (entry.maxTokens !== undefined) configuredMaxTokens.set(id, maxTokens);
    materialized.push({
      cost: NO_COST,
      id,
      name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id,
      api: "openai-completions",
      provider,
      baseUrl: source.baseURL,
      input,
      contextWindow,
      maxTokens,
      reasoning: false,
      ...(compat === undefined ? {} : { compat }),
    });
  }
  return { models: materialized, configuredMaxTokens };
}
