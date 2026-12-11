// Host SDK imports for the selector. The routing runtime shares the same DSH modules.
// dsh/probe.js reaches the runtime tree through `runtimeRequire`, but loads this module only when it runs,
// so the start-up check and `doctor` can be imported without the runtime.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { normalizeApiKey } from '@deepseek-ai/dsh-credentials';
import { INVALID_CREDENTIAL_CODE, LlmError } from '@deepseek-ai/dsh-llm';

// Libraries the runtime ships and a plugin cannot import by name. The anchor is the storage domain's own
// directory, whose node_modules tree holds every @deepseek-ai package; zod is its copy, so a schema built
// here is accepted by its DomainFacility and by the Typert gateway.
const hostRequire = createRequire(import.meta.resolve('@deepseek-ai/dsh-storage-domain/package.json'));
// Resolve DSH through the launcher hooks, including pnpm workspaces with isolated dependencies.
const runtimeLibraries = Object.assign(name => hostRequire(name), { resolve: name => fileURLToPath(import.meta.resolve(name)) });
export const runtimeRequire = () => runtimeLibraries;   // dsh/probe.js: a `require` that sees the runtime's packages
export const zod = hostRequire('zod').z;   // selection-store.js, projections.js, host.js, index.js: schemas
export const yaml = hostRequire('js-yaml');   // sources/endpoints-source.js: reads the declaration file (JSON is YAML)

// Configuration schemas
export { default as schemastery } from '@deepseek-ai/schemastery';   // index.js, policy.js, compaction.js: each plugin's Config

// Typert and storage
export { Remote } from '@deepseek-ai/dsh-typert-protocol';   // index.js: marks get and set as remote methods
export { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';   // index.js: base class of HermesRoleService
export { defineDomain } from '@deepseek-ai/dsh-storage-domain';   // selection-store.js: the hermes_role_selection domain

// Cordis, scope and delegation
export { Context } from '@deepseek-ai/cordis';   // compaction.js: Context.isolate for the private realm
export { carrierKeyOf } from '@deepseek-ai/dsh-scope';   // host.js: the carrier of a role request
export { scopeOf } from '@deepseek-ai/dsh-scope';   // policy.js, compaction.js: an agent's scope
export { scopeChainOf } from '@deepseek-ai/dsh-scope';   // policy.js, compaction.js: root of a delegation chain
export { delegationDepthOf } from '@deepseek-ai/dsh-subagent';   // policy.js, compaction.js: root or child
export * as SubagentTool from '@deepseek-ai/dsh-tool-subagent';   // policy.js: the native delegation config it wraps

// Model requests, credentials and the environment
export { LlmError } from '@deepseek-ai/dsh-llm';   // sources/registry.js, ib-source.js, endpoints-source.js: refusals a turn shows
export function assertUsableApiKey(raw, provider, ref) {
  const checked = normalizeApiKey(raw);
  if (checked.ok) return checked.value;
  const defect = checked.reason === 'empty' ? 'is blank' : 'contains characters no HTTP header can carry';
  throw new LlmError(`${provider}: the API key resolved from ${ref} ${defect}`, INVALID_CREDENTIAL_CODE);
}
export { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm';   // sources/endpoints-source.js: image access for a route
export { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';   // sources/endpoints-source.js: the stock adapter, never the lease adapter
export { credentialRef } from '@deepseek-ai/dsh-credentials';   // sources/ib-source.js: the bearer token's reference
export { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';   // sources/ib-source.js, endpoints-source.js: environment fallback for a key

// Compaction
export { default as BasicCompaction } from '@deepseek-ai/dsh-compaction-basic';   // compaction.js: the engine the private realm runs
export { default as CompactionEngine } from '@deepseek-ai/dsh-compaction';   // compaction.js: base class of the dispatcher
export { ManualCompactionError } from '@deepseek-ai/dsh-compaction';   // compaction.js: the refusal of a busy manual compaction

// pi-ai: the pieces a declared endpoint is built from
export { createProvider } from '@earendil-works/pi-ai';   // sources/endpoints-source.js: the provider object
export { getSupportedThinkingLevels } from '@earendil-works/pi-ai';   // sources/endpoints-source.js: valid reasoning efforts
export { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';   // sources/endpoints-source.js: the anthropic-messages wire
export { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';   // sources/endpoints-source.js: the openai-completions wire
export { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';   // sources/endpoints-source.js: the installed model catalog

// Bundled Inference Brain router, request adapters and serial delegation
export { ContextProbingAdapter } from '../runtime/adapter.js';   // sources/ib-source.js: reads the served window
export { HermesPiAiAdapter } from '../runtime/adapter.js';   // sources/ib-source.js: the adapter behind the lease
export { HermesRoutingAdapter } from '../runtime/router.js';   // sources/ib-source.js: the shared router's front
export { resolveHermesProfiles } from '../runtime/resolver.js';   // sources/ib-source.js, endpoints-source.js: profiles of a hand-declared endpoint
export { DEFAULT_CONTEXT_WINDOW } from '../runtime/models.js';   // sources/ib-source.js: window when none is stated
export { DEFAULT_MAX_TOKENS } from '../runtime/models.js';   // sources/ib-source.js: output limit when none is stated
export * as NativeSerial from '../runtime/serial-delegation.js';   // delegation.js: the serial gate it wraps
