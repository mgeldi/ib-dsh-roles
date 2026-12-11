// The interface every model source implements (design 3.1) and the check the registry and both
// source lanes apply to it. Typedefs only otherwise: a source is a plain object, not a base class.
import { isSourceId } from '../selection-id.js';

/**
 * @typedef {Object} ModelSource
 * @property {string} id                          'ib' | 'cloud' | a future id; also the id prefix it owns (selection-id.js)
 * @property {(selectionId: string) => boolean} owns
 * @property {(opts?: {refresh?: boolean, signal?: AbortSignal}) => Promise<SourceSnapshot>} snapshot
 *           Never rejects for an unreachable or broken source: it answers status 'down' or 'error'.
 *           Rejects only when the signal aborts.
 * @property {(selectionId: string, effort?: string) => Route} routeFor   throws LlmError when not routable now or the effort is not offered
 * @property {(selectionId: string) => Route} compactRouteFor     the no-thinking sibling for compaction
 * @property {(provider: string, model: string) => Route | undefined} compactRouteForRoute
 * @property {() => void} dispose
 *
 * @typedef {{provider: string, model: string, reasoningEffort?: string}} Route      frozen
 *
 * @typedef {Object} SourceSnapshot
 * @property {'ok' | 'down' | 'error'} status
 * @property {string} [message]      sanitized sentence for the dialog (status down or error)
 * @property {string} [note]         one line for the group header, e.g. the loaded model
 * @property {Group[]} groups
 *
 * @typedef {Object} Group
 * @property {string} id             'ib-roles' | 'endpoints' | 'ib-models' | a future id
 * @property {'candidates' | 'all'} tier    'all' groups sit behind the "all models" step
 * @property {number} order          10 roles, 20 endpoints, 100 all models; sorts the registry's groups, not on the wire
 * @property {string} [title]        only for a group id the client has no copy for
 * @property {string} [hint]
 * @property {Entry[]} entries
 *
 * @typedef {Object} Entry
 * @property {string} id             the selection id
 * @property {'role' | 'model' | 'endpoint'} kind
 * @property {string} label          role name | model display name | declared label
 * @property {string} [targetKey]    role: the key of its model
 * @property {string} [targetLabel]  role: that model's display name
 * @property {string} [mode]         role: its runtime mode word
 * @property {number} [context]      tokens one request can count on (slot_context, else context)
 * @property {boolean} [vision]      absent when unknown
 * @property {number} [speedTps]     measured decode speed, only when decode_tokens >= 2000
 * @property {string} [speedTier]    catalog word, when it is not 'unknown'
 * @property {string} [engine]       'strata' | 'ninfer' | 'llama-cpp' | ... | 'api'
 * @property {'loaded' | 'loading' | 'sleeping'} [state]
 * @property {('orchestrator' | 'implementer')[]} slots   which slots may take it
 * @property {boolean} selectable
 * @property {'unavailable' | 'target-missing' | 'mode-unsupported' | 'missing-key'} [reason]
 * @property {string} [keyRef]       endpoint with reason 'missing-key': the NAME of its credential reference, never a value
 * @property {string[]} [efforts]    the reasoning levels offered, lowest first; absent when the entry offers none
 * @property {string} [defaultEffort]   the level a request carries when no effort is chosen; only with efforts
 */

const METHODS = ['owns', 'snapshot', 'routeFor', 'compactRouteFor', 'compactRouteForRoute', 'dispose'];

/** Returns `source` when it implements ModelSource; otherwise throws a TypeError that names every member that is wrong. */
export function assertSource(source) {
  const problems = [];
  if (!isSourceId(source?.id)) problems.push('id must be a source id (lowercase letters, digits and "-", not "role")');
  for (const method of METHODS) if (typeof source?.[method] !== 'function') problems.push(`${method} must be a function`);
  if (problems.length) throw new TypeError(`Invalid model source${typeof source?.id === 'string' ? ` "${source.id}"` : ''}: ${problems.join('; ')}.`);
  return source;
}
