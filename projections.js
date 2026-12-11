import { zod as z } from './dsh/sdk.js';

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const choiceSchema = z.object({ provider: z.string().min(1), model: z.string().min(1), reasoningEffort: z.string().optional() }).strict();
const configSchema = z.object({ provider: z.string().min(1), model: z.string().min(1) }).passthrough();
export const NATIVE_CHOICE_KEY = 'hermes-role-native-choice';
export const OWN_REQUEST_HEADER_KEY = 'hermes-role-own-header';

export function selectionOf(config) {
  if (!config || typeof config.provider !== 'string' || !config.provider || typeof config.model !== 'string' || !config.model)
    return null;
  return { provider: config.provider, model: config.model,
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: String(config.reasoningEffort) }) };
}
export function sameSelection(left, right) {
  return left?.provider === right?.provider && left?.model === right?.model && left?.reasoningEffort === right?.reasoningEffort;
}

/** Mirror native ModelSelectionProjectionState, keeping exact pending consumption. */
export function applyNativeChoice(state, event) {
  if (event.type === 'model/selection') {
    const pending = selectionOf(event.data);
    return sameSelection(state.pending, pending) ? state : { lastUsed: state.lastUsed, pending };
  }
  if (event.type !== 'request/header') return state;
  const lastUsed = selectionOf(event.data?.header?.config);
  const pending = sameSelection(state.pending, lastUsed) ? null : state.pending;
  return sameSelection(state.lastUsed, lastUsed) && state.pending === pending ? state : { lastUsed, pending };
}

// Pure, host-only definitions: no wire view, events, model requests or IO.
// The native registry owns folding and lifecycle; consumers never read raw
// live logs through deprecated Session.eventAt/ownEvents/snapshotEvents.
export const nativeChoiceProjection = Object.freeze({
  key: NATIVE_CHOICE_KEY, stateVersion: 1,
  stateSchema: z.object({ pending: choiceSchema.nullable(), lastUsed: choiceSchema.nullable() }).strict(),
  init: () => ({ pending: null, lastUsed: null }), apply: applyNativeChoice,
});

export const ownRequestHeaderProjection = Object.freeze({
  key: OWN_REQUEST_HEADER_KEY, stateVersion: 1,
  stateSchema: z.object({ inheritedEventCount: integer, ownHeaderConfig: configSchema.nullable() }).strict(),
  init: (_header, inheritedEventCount) => ({ inheritedEventCount, ownHeaderConfig: null }),
  apply: (state, event) => event.type === 'request/header' && event.seq >= state.inheritedEventCount
    ? { inheritedEventCount: state.inheritedEventCount, ownHeaderConfig: event.data.header.config } : state,
});
