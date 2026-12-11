// Selection ids (REQUIREMENTS D1): the one string a slot stores. Pure and import-free, so the host,
// the sources and the client's build share it.
//   role:<name>        a role of Inference Brain      { source: 'ib', kind: 'role' }
//   <key>              a model of Inference Brain     { source: 'ib', kind: 'model' }; no colon
//   <source>:<entry>   an entry of another source     { source, kind: 'endpoint' }, e.g. cloud:sonnet-5-5
// Saved ids of earlier versions (a model key, cloud:<id>) are ids of this grammar unchanged.
const NAME = /^[A-Za-z0-9._-]{1,256}$/;   // a model key and a role name use these characters
const SOURCE = /^[a-z][a-z0-9-]{0,31}$/;

/** A source id: also the prefix its ids carry, except 'ib' (role:<name> and bare keys) and 'role' (a prefix, never a source). */
export const isSourceId = value => typeof value === 'string' && SOURCE.test(value) && value !== 'role';

/** `{ source, kind, name }`, or null when `id` is not a selection id. */
export function parseSelectionId(id) {
  if (typeof id !== 'string') return null;
  const colon = id.indexOf(':');
  if (colon < 0) return NAME.test(id) ? { source: 'ib', kind: 'model', name: id } : null;
  const prefix = id.slice(0, colon), name = id.slice(colon + 1);
  if (!NAME.test(name)) return null;
  if (prefix === 'role') return { source: 'ib', kind: 'role', name };
  return isSourceId(prefix) && prefix !== 'ib' ? { source: prefix, kind: 'endpoint', name } : null;
}

/** The inverse of parseSelectionId; `source` matters for kind 'endpoint' only. Throws for parts that make no id. */
export function formatSelectionId({ source, kind, name }) {
  const id = kind === 'role' ? `role:${name}` : kind === 'model' ? name : `${source}:${name}`;
  const parsed = parseSelectionId(id);
  if (parsed?.kind !== kind || parsed.name !== name || (kind === 'endpoint' && parsed.source !== source))
    throw new TypeError(`Not a selection id: ${JSON.stringify({ source, kind, name })}.`);
  return id;
}

/** The id of the source that owns `id`, or null when `id` is not a selection id. */
export function ownerOf(id) {
  return parseSelectionId(id)?.source ?? null;
}
