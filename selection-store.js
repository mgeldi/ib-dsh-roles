import { isAbsolute } from 'node:path';
import { zod as z, defineDomain } from './dsh/sdk.js';

const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const key = z.string().min(1).max(1024).refine(value => value.trim() === value && !/[\u0000-\u001f]/u.test(value));
// A chosen reasoning level: a non-empty name, never a control character. Slots without one are absent.
const level = z.string().min(1).max(64).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
export const rolePairSchema = z.strictObject({ orchestrator: key, implementer: key.nullable(),
  efforts: z.strictObject({ orchestrator: level.optional(), implementer: level.optional() }).optional() });
export const roleIdentitySchema = z.strictObject({
  id: key.refine(value => !['__proto__', 'prototype', 'constructor'].includes(value)),
  createdAt: integer, cwd: z.string().refine(isAbsolute).nullable(),
  isSeeded: z.boolean(), parentSession: key.nullable(), firstLiveSeq: integer,
});
const sourceSchema = z.enum(['explicit', 'defaults', 'fork']);
const historySchema = z.strictObject({ revision: integer.min(1), pair: rolePairSchema,
  boundarySeq: integer.nullable(), at: integer, source: sourceSchema });
// Absent equals absent; otherwise the same keys with the same values. A changed level is a different pair.
const sameEfforts = (left, right) => (left === undefined || right === undefined)
  ? left === undefined && right === undefined
  : left.orchestrator === right.orchestrator && left.implementer === right.implementer;
const samePair = (left, right) => left.orchestrator === right.orchestrator && left.implementer === right.implementer && sameEfforts(left.efforts, right.efforts);
const recordSchema = z.strictObject({ identity: roleIdentitySchema, pair: rolePairSchema,
  revision: integer.min(1), source: sourceSchema, history: z.array(historySchema).min(1) }).superRefine((record, context) => {
  const latest = record.history.at(-1);
  if (record.revision !== latest.revision || !samePair(record.pair, latest.pair) || record.source !== latest.source)
    context.addIssue({ code: 'custom', message: 'Current choice must match its latest history revision.' });
  let boundary = -1, timestamp = -1;
  for (const [index, entry] of record.history.entries()) {
    if (entry.revision !== index + 1 || entry.at < timestamp || (entry.boundarySeq !== null && entry.boundarySeq < boundary))
      context.addIssue({ code: 'custom', message: 'Selection history must have ordered revisions and boundaries.' });
    if (entry.boundarySeq !== null) boundary = entry.boundarySeq;
    timestamp = entry.at;
  }
});
export const roleSelectionStateSchema = z.strictObject({ version: z.literal(1), defaults: rolePairSchema.nullable(),
  sessions: z.record(z.string(), recordSchema) }).superRefine((state, context) => {
  for (const [id, record] of Object.entries(state.sessions)) {
    if (id !== record.identity.id) context.addIssue({ code: 'custom', message: 'Session key must match its durable identity.' });
  }
});

function immutable(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) immutable(item);
    Object.freeze(value);
  }
  return value;
}
function snapshot(value) { return value === undefined ? undefined : immutable(structuredClone(value)); }

export const roleSelectionDomainSpec = defineDomain({
  name: 'hermes_role_selection', version: 1, layout: 'single', tables: {},
  global: { schema: roleSelectionStateSchema, initial: immutable({ version: 1, defaults: null, sessions: {} }) },
});

export class RoleSelectionError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RoleSelectionError'; this.code = code;
  }
}
function validate(schema, value, code) {
  const result = schema.safeParse(value);
  if (!result.success) throw new RoleSelectionError(code, 'Role selection data is invalid.', result.error);
  return result.data;
}

/** Canonical session identity; its cwd is immutable creation cwd, not current cwd. */
export function normalizeIdentity(value) {
  if (!value || typeof value !== 'object') throw new RoleSelectionError('invalid-identity', 'Session identity is required.');
  return validate(roleIdentitySchema, { id: value.id, createdAt: value.createdAt, cwd: value.cwd ?? null,
    isSeeded: value.isSeeded, parentSession: value.parentSession ?? null, firstLiveSeq: value.firstLiveSeq }, 'invalid-identity');
}

/**
 * Read durable native identity without mutating its header. The v1 field name
 * firstLiveSeq denotes the persisted inherited cut, NOT Session.firstLiveSeq
 * (that constructor offset changes every time a stored log is resumed).
 */
export function identityOf(session) {
  return immutable({ ...normalizeIdentity({ ...session.header, firstLiveSeq: session.inheritedEventCount }),
    ...(session.header.origin === undefined ? {} : { origin: session.header.origin }),
    ...(session.header.delegationDepth === undefined ? {} : { delegationDepth: session.header.delegationDepth }) });
}

function sameIdentity(left, right) {
  return Object.keys(left).every(field => left[field] === right[field]);
}
function ownRecord(state, identity) {
  const record = Object.hasOwn(state.sessions, identity.id) ? state.sessions[identity.id] : undefined;
  if (record && !sameIdentity(record.identity, identity))
    throw new RoleSelectionError('identity-conflict', 'This session ID belongs to a different durable session.');
  return record;
}

// global.set is durable but has no atomic transform; serialize read-modify-write
// across every facade borrowing this exact native domain handle.
const queues = new WeakMap();
function enqueue(domain, job) {
  const result = (queues.get(domain) ?? Promise.resolve()).then(job);
  queues.set(domain, result.catch(() => {}));
  return result;
}

function cutRevision(record, forkCut) {
  const cut = typeof forkCut === 'number' ? { seq: forkCut } : forkCut;
  if (!cut || !Number.isSafeInteger(cut.seq) || cut.seq < 0 ||
    (cut.at !== undefined && (!Number.isSafeInteger(cut.at) || cut.at < 0))) return undefined;
  const history = record.history.filter(entry => cut.at === undefined || entry.at <= cut.at);
  // An unbounded explicit edit cannot be assigned to either side of an event cut.
  if (history.some(entry => entry.boundarySeq === null)) return undefined;
  return history.findLast(entry => entry.boundarySeq <= cut.seq);
}

/** Borrow a supported native domain. The plugin owns open/close lifecycle. */
export class RoleSelectionStore {
  #domain; #now;
  constructor(domain, { now = Date.now } = {}) {
    if (!domain?.global || typeof domain.global.get !== 'function' || typeof domain.global.set !== 'function' || typeof now !== 'function')
      throw new TypeError('RoleSelectionStore requires a native global domain handle.');
    this.#domain = domain; this.#now = now;
    this.#state();
  }
  #state() { return validate(roleSelectionStateSchema, this.#domain.global.get(), 'invalid-state'); }
  defaults() { return snapshot(this.#state().defaults); }
  read(identity) { return snapshot(ownRecord(this.#state(), normalizeIdentity(identity))); }

  #record(identity, pair, previous, source, boundarySeq) {
    if (boundarySeq !== null) {
      const latestBoundary = previous?.history.findLast(entry => entry.boundarySeq !== null)?.boundarySeq;
      if (boundarySeq < identity.firstLiveSeq || (latestBoundary !== undefined && boundarySeq < latestBoundary))
        throw new RoleSelectionError('boundary-regression', 'Selection boundary cannot precede session history.');
    }
    const revision = (previous?.revision ?? 0) + 1;
    const at = Math.max(validate(integer, this.#now(), 'invalid-time'), previous?.history.at(-1).at ?? 0);
    const entry = { revision, pair, boundarySeq, at, source };
    return { identity, pair, revision, source, history: [...(previous?.history ?? []), entry] };
  }

  /** Save an explicit pair and defaults in one durable write, or defaults only. */
  async choose(identity, pair, { expectedRevision, boundarySeq } = {}) {
    // Validate and copy the admitted intent before it waits behind durable IO.
    const chosen = validate(rolePairSchema, pair, 'invalid-pair');
    const normalized = identity === undefined ? undefined : normalizeIdentity(identity);
    if (expectedRevision !== undefined) validate(integer, expectedRevision, 'invalid-revision');
    if (boundarySeq !== undefined) validate(integer, boundarySeq, 'invalid-boundary');
    return enqueue(this.#domain, async () => {
      const state = this.#state();
      const previous = normalized === undefined ? undefined : ownRecord(state, normalized);
      if (expectedRevision !== undefined && expectedRevision !== (previous?.revision ?? 0))
        throw new RoleSelectionError('revision-conflict', 'Role selection changed before this edit was saved.');
      const record = normalized === undefined ? undefined : this.#record(normalized, chosen, previous, 'explicit', boundarySeq ?? null);
      const next = validate(roleSelectionStateSchema, { ...state, defaults: chosen,
        sessions: record === undefined ? state.sessions : { ...state.sessions, [normalized.id]: record } }, 'invalid-state');
      await this.#domain.global.set(immutable(next));
      return snapshot(record ?? chosen);
    });
  }

  /** Initialize only proven fresh roots/forks; resume/navigation are read-only. */
  async initializeFresh(identity, { source, parentIdentity, forkCut } = {}) {
    const normalized = normalizeIdentity(identity);
    const subagent = identity.origin === 'subagent' || identity.delegationDepth > 0;
    const parent = source === 'fork' && parentIdentity ? normalizeIdentity(parentIdentity) : undefined;
    const admittedCut = typeof forkCut === 'object' && forkCut !== null ? { seq: forkCut.seq, at: forkCut.at } : forkCut;
    return enqueue(this.#domain, async () => {
      const state = this.#state();
      const previous = ownRecord(state, normalized);
      if (previous) return snapshot(previous);
      let pair, recordSource;
      if (source === 'startup' && !normalized.isSeeded && normalized.parentSession === null &&
        normalized.firstLiveSeq === 0 && !subagent) {
        if (state.defaults === null) return undefined;
        pair = state.defaults; recordSource = 'defaults';
      } else if (source === 'fork' && normalized.isSeeded && normalized.parentSession !== null &&
        !subagent) {
        if (!parent || admittedCut === undefined) return undefined;
        if (parent.id !== normalized.parentSession) return undefined;
        const cut = typeof admittedCut === 'number' ? admittedCut : admittedCut?.seq;
        if (cut !== normalized.firstLiveSeq) return undefined;
        const parentRecord = ownRecord(state, parent);
        if (!parentRecord) return undefined;
        const revision = cutRevision(parentRecord, admittedCut);
        if (!revision) return undefined;
        pair = revision.pair; recordSource = 'fork';
      } else return undefined;
      const record = this.#record(normalized, pair, undefined, recordSource, normalized.firstLiveSeq);
      const next = validate(roleSelectionStateSchema, { ...state, sessions: { ...state.sessions, [normalized.id]: record } }, 'invalid-state');
      await this.#domain.global.set(immutable(next));
      return snapshot(record);
    });
  }
}
