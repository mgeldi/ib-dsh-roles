// Shared host/browser protocol. The client builder embeds this pure factory,
// so both faces validate the same schema without another SDK/React instance.
export function makeRoleRemoteSpec(z) {
  const packageName = 'dsh-hermes-roles';
  const key = z.string().min(1).max(512).refine(value => !/[\u0000-\u001f\u007f]/.test(value));
  const level = z.string().min(1).max(64).refine(value => !/[\u0000-\u001f\u007f]/.test(value));
  const pair = z.object({ orchestrator: key, implementer: key.nullable(),
    // The reasoning level chosen per slot; a slot without one is absent, never "off" or an empty string.
    efforts: z.object({ orchestrator: level.optional(), implementer: level.optional() }).strict().optional() }).strict();
  const request = z.object({ sessionId: key.optional() }).strict();
  const choose = z.object({ sessionId: key.optional(), pair, expectedRevision: z.number().int().nonnegative().optional() }).strict();
  // One row of the dialog, built by the host from an allowlist: no path, program, hint, history
  // object or credential value. `id` is a selection id (selection-id.js). `keyRef` is the NAME of
  // the credential reference an endpoint is missing (reason 'missing-key'), never a value.
  const entry = z.object({
    id: key, kind: z.enum(['role', 'model', 'endpoint']), label: z.string().min(1),
    targetKey: key.optional(), targetLabel: z.string().optional(), mode: z.string().optional(),
    context: z.number().int().positive().optional(), vision: z.boolean().optional(),
    speedTps: z.number().positive().optional(), speedTier: z.string().optional(), engine: z.string().optional(),
    state: z.enum(['loaded', 'loading', 'sleeping']).optional(),
    slots: z.array(z.enum(['orchestrator', 'implementer'])).min(1), selectable: z.boolean(),
    reason: z.enum(['unavailable', 'target-missing', 'mode-unsupported', 'missing-key']).optional(),
    keyRef: z.string().min(1).optional(),
    // The reasoning levels an entry offers, lowest first, and the level a request carries when none is chosen.
    // Both are absent for entries that offer no choice; no value here is ever a path, a key or a wire model id.
    efforts: z.array(z.string().min(1)).optional(),
    defaultEffort: z.string().min(1).optional(),
  }).strict();
  const source = z.object({
    id: z.string().min(1), status: z.enum(['ok', 'down', 'error']),
    message: z.string().optional(), note: z.string().optional(),
  }).strict();
  // A group of tier 'all' sits behind the "all models" step; `title` is only for a group id the client has no copy for.
  const group = z.object({
    id: z.string().min(1), source: z.string().min(1), tier: z.enum(['candidates', 'all']),
    title: z.string().optional(), hint: z.string().optional(), entries: z.array(entry),
  }).strict();
  const state = z.object({
    managed: z.boolean(), legacy: z.boolean(), pair: pair.nullable(), defaults: pair.nullable(),
    revision: z.number().int().nonnegative(), busy: z.boolean(), sources: z.array(source), groups: z.array(group),
  }).strict();
  const codec = (name, schema) => ({ mode: 'strict', typeSymbol: `${packageName}/client#${name}`, create: () => schema });
  const descriptors = [
    { id: `${packageName}#hermesRoles/get`, service: 'hermesRoles', namespace: 'hermesRoles', method: 'get',
      invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('GetRequest', request) }],
      cancellation: { parameter: 'signal' }, result: codec('RoleState', state) },
    { id: `${packageName}#hermesRoles/set`, service: 'hermesRoles', namespace: 'hermesRoles', method: 'set',
      invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('SetRequest', choose) }],
      cancellation: { parameter: 'signal' }, result: codec('RoleState', state) },
  ];
  return { package: packageName, descriptors, schemas: { request, choose, pair, entry, source, group, state } };
}
