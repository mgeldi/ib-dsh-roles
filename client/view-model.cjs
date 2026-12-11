'use strict';

// The whole logic of the dialog and the button, pure: the state the host sent and the draft of
// the person to plain objects that the components draw. No React, no browser, no dsh.
//
//   state (RoleState, remote-spec.js)  +  edits (what the person changed)  ->  draft, cards, rows
//
// `edits` is `{ picks?: {slot: id | null}, efforts?: {slot: level}, active?: slot }`. The draft is
// the saved pair (or a proposal, or nothing) with the edits laid over it, so a reload of the state
// never drops a pick or a reasoning level.
const { SLOTS, GROUPS, REASONS, EFFORT_LABELS, STATES, ERRORS, dialog: D, button: B } = require('./strings.cjs');
const { ownerOf } = require('../selection-id.js');
const { factsText, displayName, shortName, shortNameOfId, nameOfId, matchesQuery } = require('./format.cjs');

const FILTERS = ['all', 'roles', 'models', 'endpoints'];
const PRIMARY_GROUPS = ['ib-roles', 'ib-models', 'endpoints'];
const slotOf = id => SLOTS.find(slot => slot.id === id);

/** The pair the dialog treats as saved. The start screen has no conversation: its pair is the default. */
function savedPairOf(value, hero) {
  if (!value) return null;
  return (hero ? value.pair ?? value.defaults : value.pair) ?? null;
}

const indexes = new WeakMap();
/** id -> { entry, group } over every group of the state. */
function indexOfState(value) {
  if (!value) return new Map();
  let index = indexes.get(value);
  if (!index) {
    index = new Map();
    for (const group of value.groups) for (const entry of group.entries) if (!index.has(entry.id)) index.set(entry.id, { entry, group });
    indexes.set(value, index);
  }
  return index;
}

/**
 * What a slot's choice is right now. `ok`: listed, selectable, allowed in the slot. `blocked`: listed
 * but not usable (reason in `reason`). `unverifiable`: not listed because its source does not answer.
 * `gone`: not listed although its source answers. `none` and `empty`: the implementer's null, nothing.
 */
function resolveChoice(value, slotId, id) {
  if (id === null) return { status: 'none' };
  if (id === undefined) return { status: 'empty' };
  const hit = indexOfState(value).get(id);
  if (hit) {
    if (!hit.entry.slots.includes(slotId)) return { status: 'blocked', entry: hit.entry, reason: 'wrong-slot' };
    if (!hit.entry.selectable) return { status: 'blocked', entry: hit.entry, reason: hit.entry.reason ?? 'unavailable' };
    return { status: 'ok', entry: hit.entry };
  }
  const source = value.sources.find(candidate => candidate.id === ownerOf(id));
  return { status: source && source.status !== 'ok' ? 'unverifiable' : 'gone', id };
}

const locked = (slot, picks) => slot.needs !== undefined && picks[slot.needs] === undefined;

// Roles named exactly like the two slots are the proposal of a conversation that has no pair and no default.
function proposalOf(value) {
  const picks = Object.fromEntries(SLOTS.map(slot => [slot.id, `role:${slot.id}`]));
  return SLOTS.every(slot => resolveChoice(value, slot.id, picks[slot.id]).status === 'ok') ? picks : null;
}

/**
 * The draft: `picks` (slot -> id; null is "Kein separates Modell"; undefined is not chosen), the
 * slot that is `active`, the `saved` pair, the slots `edited` by the person and the slots that
 * still hold the `proposed` roles.
 */
function draftOf(value, hero, edits = {}) {
  const saved = savedPairOf(value, hero);
  const proposal = value && !saved && value.pair === null && value.defaults === null ? proposalOf(value) : null;
  const base = saved ? Object.fromEntries(SLOTS.map(slot => [slot.id, saved[slot.id] ?? (slot.required ? undefined : null)])) : proposal ?? {};
  const picks = { ...base, ...edits.picks };
  const touched = slot => edits.picks !== undefined && slot.id in edits.picks;
  const savedPick = slot => saved ? saved[slot.id] ?? null : undefined;
  const worrying = saved ? SLOTS.find(slot => ['gone', 'blocked'].includes(resolveChoice(value, slot.id, picks[slot.id]).status)) : undefined;
  let active = slotOf(edits.active) ? edits.active : worrying?.id ?? SLOTS[0].id;
  if (locked(slotOf(active), picks)) active = slotOf(active).needs;
  // The level of a slot: the edit for it, else the saved level while its pick did not change (the
  // new entry's default then applies). A slot without a level has no key.
  const efforts = {};
  for (const slot of SLOTS) {
    const explicit = edits.efforts?.[slot.id];
    if (explicit !== undefined) { efforts[slot.id] = explicit; continue; }
    if (saved && (picks[slot.id] ?? null) === (saved[slot.id] ?? null) && saved.efforts?.[slot.id] !== undefined) efforts[slot.id] = saved.efforts[slot.id];
  }
  return {
    picks, efforts, active, saved,
    edited: new Set(SLOTS.filter(slot => touched(slot) && picks[slot.id] !== savedPick(slot)).map(slot => slot.id)),
    proposed: new Set(proposal ? SLOTS.filter(slot => !touched(slot)).map(slot => slot.id) : []),
  };
}

/** The level the control shows: the explicit one; else the default of a usable entry that offers levels. */
function effortOf(value, draft, slot) {
  const explicit = draft.efforts?.[slot.id];
  if (explicit !== undefined) return explicit;
  if (!value) return undefined;
  const choice = resolveChoice(value, slot.id, draft.picks[slot.id]);
  if (choice.status !== 'ok') return undefined;
  const offered = Array.isArray(choice.entry.efforts) ? choice.entry.efforts : [];
  return offered.length > 0 ? choice.entry.defaultEffort ?? offered[0] : undefined;
}

/** The pair "Übernehmen" sends: every slot, null for an optional slot that is not chosen, and the levels. */
function pairOf(draft) {
  const pair = Object.fromEntries(SLOTS.map(slot => [slot.id, draft.picks[slot.id] ?? null]));
  const levels = Object.entries(draft.efforts ?? {}).filter(([, level]) => level !== undefined);
  if (levels.length > 0) pair.efforts = Object.fromEntries(levels);
  return pair;
}

const levelOf = (draft, slotId) => draft.efforts?.[slotId] ?? null;

function isDirty(draft) {
  if (!draft.saved) return SLOTS.some(slot => draft.picks[slot.id] !== undefined || draft.efforts?.[slot.id] !== undefined);
  return SLOTS.some(slot => (draft.picks[slot.id] ?? null) !== (draft.saved[slot.id] ?? null) || levelOf(draft, slot.id) !== (draft.saved.efforts?.[slot.id] ?? null));
}

/** Whether "Übernehmen" may send: chosen where required, changed, and every changed choice usable. */
function canApply(value, hero, edits, { busy = false, saving = false } = {}) {
  if (!value || busy || saving) return false;
  const draft = draftOf(value, hero, edits);
  if (!isDirty(draft)) return false;
  const picked = SLOTS.every(slot => {
    const id = draft.picks[slot.id];
    if (id === undefined) return !slot.required;
    if (id === null) return !slot.required;
    // An unchanged choice stays allowed although it cannot be checked or used now: the host takes it as it is.
    if (draft.saved && draft.saved[slot.id] === id) return true;
    return resolveChoice(value, slot.id, id).status === 'ok';
  });
  if (!picked) return false;
  return SLOTS.every(slot => {
    const level = draft.efforts?.[slot.id];
    if (level === undefined) return true;
    // An unchanged level stays allowed although the entry no longer offers it (a stale one): the host takes it as it is.
    if (draft.saved && level === draft.saved.efforts?.[slot.id]) return true;
    const choice = resolveChoice(value, slot.id, draft.picks[slot.id]);
    return choice.status === 'ok' && Array.isArray(choice.entry.efforts) && choice.entry.efforts.includes(level);
  });
}

/** The edits after the person chose `id` for `slotId` (null: the optional slot's "no separate model"). */
function pick(value, hero, edits, slotId, id) {
  const slot = slotOf(slotId);
  const draft = draftOf(value, hero, edits);
  if (!slot || !value || locked(slot, draft.picks)) return edits;
  if (id === null ? slot.required : resolveChoice(value, slotId, id).status !== 'ok') return edits;
  const next = { ...edits, picks: { ...edits.picks, [slotId]: id } };
  // The pick really changed: the slot's level edit drops, the new entry's default applies.
  if (edits.efforts && slotId in edits.efforts && (draft.picks[slotId] ?? null) !== (id ?? null)) {
    const efforts = { ...edits.efforts };
    delete efforts[slotId];
    next.efforts = efforts;
  }
  const follower = !draft.saved && draft.picks[slotId] === undefined ? SLOTS.find(other => other.needs === slotId && draft.picks[other.id] === undefined) : undefined;
  return follower ? { ...next, active: follower.id } : next;
}

/** The edits after the person chose `level` for `slotId`; refused when the entry is not usable or does not offer it. */
function effort(value, hero, edits, slotId, level) {
  const slot = slotOf(slotId);
  if (!slot || !value || typeof level !== 'string' || level === '') return edits;
  const draft = draftOf(value, hero, edits);
  if (locked(slot, draft.picks)) return edits;
  const choice = resolveChoice(value, slotId, draft.picks[slotId]);
  if (choice.status !== 'ok' || !Array.isArray(choice.entry.efforts) || !choice.entry.efforts.includes(level)) return edits;
  return { ...edits, efforts: { ...edits.efforts, [slotId]: level } };
}

/** The edits after the person made `slotId` the active slot; a locked slot cannot be. */
function activate(value, hero, edits, slotId) {
  const slot = slotOf(slotId);
  return slot && !locked(slot, draftOf(value, hero, edits).picks) ? { ...edits, active: slotId } : edits;
}

// ---- the left column ----------------------------------------------------------------------

function entryParts(entry) {
  const title = displayName(entry);
  const route = entry.kind === 'role' && entry.label !== title ? entry.label : undefined;
  return { title, route, facts: factsText(entry) };
}

// The reasoning-level control of a card: only when the entry is usable and offers levels. A saved
// level the entry no longer offers stays visible as a stale, disabled choice with a warning.
function effortPart(value, draft, slot, entry) {
  const offered = Array.isArray(entry.efforts) ? entry.efforts : [];
  if (offered.length === 0) return {};
  const saved = draft.saved?.efforts?.[slot.id];
  const unchanged = Boolean(draft.saved && (draft.picks[slot.id] ?? null) === (draft.saved[slot.id] ?? null));
  const stale = unchanged && saved !== undefined && !offered.includes(saved);
  const label = level => EFFORT_LABELS[level] ?? level;
  return {
    effort: {
      options: offered.map(level => ({ value: level, label: label(level) })),
      value: effortOf(value, draft, slot), changed: draft.efforts?.[slot.id] !== undefined && draft.efforts[slot.id] !== saved,
      stale, saved, warning: stale ? D.effortStale(saved, label(saved)) : undefined,
    },
  };
}

/** What one slot card shows. */
function cardOf(value, hero, edits, slot, failed = false) {
  const draft = draftOf(value, hero, edits);
  const id = draft.picks[slot.id];
  const changed = draft.edited.has(slot.id) || levelOf(draft, slot.id) !== (draft.saved?.efforts?.[slot.id] ?? null);
  const card = {
    id: slot.id, label: slot.label, active: draft.active === slot.id, locked: locked(slot, draft.picks),
    explain: id === null && slot.explainNone ? slot.explainNone : slot.explain,
    tag: draft.proposed.has(slot.id) ? D.proposed : changed ? D.changed : undefined,
    status: 'empty', title: slot.empty,
  };
  if (!value) return { ...card, status: failed ? 'unavailable' : 'loading', title: failed ? D.notLoaded : D.loading };
  if (card.locked) return { ...card, status: 'waiting', title: slot.waiting };
  const choice = resolveChoice(value, slot.id, id);
  if (choice.status === 'empty') return { ...card, hint: slot.needs ? slot.emptyHint : undefined };
  if (choice.status === 'none') return { ...card, status: 'none', title: slot.none, hint: slot.noneHint };
  if (choice.status === 'ok') return { ...card, status: 'ok', ...entryParts(choice.entry), state: choice.entry.state, ...effortPart(value, draft, slot, choice.entry) };
  if (choice.status === 'blocked') {
    const warning = choice.reason === 'wrong-slot' ? D.wrongSlot : (REASONS[choice.reason] ?? REASONS.unavailable)(choice.entry);
    return { ...card, status: 'blocked', ...entryParts(choice.entry), warning };
  }
  if (choice.status === 'gone') return { ...card, status: 'gone', title: nameOfId(id), warning: D.gone, hint: D.goneHint };
  return { ...card, status: 'unverifiable', title: nameOfId(id), hint: D.unverified };
}

const cardsOf = (value, hero, edits, failed = false) => SLOTS.map(slot => cardOf(value, hero, edits, slot, failed));

// ---- the right column ---------------------------------------------------------------------

const slotWord = (name, slotId) => name === slotId || new RegExp(`^${slotId}[-_.]`).test(name);

function rowOf(entry, draft, slotId) {
  const reason = entry.selectable ? undefined : entry.reason === undefined ? REASONS.unavailable(entry) : (REASONS[entry.reason] ?? REASONS.unavailable)(entry);
  const state = entry.state ? { tone: entry.state, text: STATES[entry.state] } : undefined;
  const { title: label, route, facts } = entryParts(entry);
  const assigned = SLOTS.filter(slot => draft.picks[slot.id] === entry.id).map(slot => slot.label);
  return {
    id: entry.id, kind: entry.kind, label, route, facts, key: entry.kind === 'model' && entry.id !== label ? entry.id : undefined,
    mode: entry.mode, state, tags: assigned.length === 2 ? [D.bothRoles] : assigned, selectable: entry.selectable, reason, current: draft.picks[slotId] === entry.id,
    ariaLabel: [label, route && D.roleRoute(route), facts, state?.text, assigned.length ? assigned.join(', ') : undefined, reason].filter(Boolean).join(', '),
  };
}

function sourceOf(value, id) {
  return value.sources.find(candidate => candidate.id === id);
}

function noticeOf(source) {
  if (!source || source.status === 'ok') return undefined;
  const generic = source.id === 'ib' ? D.ibDown : D.sourceError;
  return { source: source.id, status: source.status, message: source.message ?? generic, hint: source.id === 'ib' && source.status === 'down' ? D.ibDownHint : undefined };
}

function filterOf(group) {
  const contains = kind => group.entries.length > 0 && group.entries.every(entry => entry.kind === kind);
  if (group.id === 'ib-roles' || contains('role')) return 'roles';
  if (group.id === 'ib-models' || contains('model')) return 'models';
  return 'endpoints';
}

/** Keep source failures visible within their filter, even when no candidates match a search. */
function groupOf(value, draft, slot, group, { first, query, hasLoadedRow }) {
  const copy = GROUPS[group.id] ?? {};
  const source = sourceOf(value, group.source);
  const allowed = group.entries.filter(entry => entry.slots.includes(slot.id));
  const matches = allowed.filter(entry => matchesQuery(entry, query));
  const preferred = entry => slotWord(entry.label, slot.id);
  const ordered = group.id === 'ib-roles' ? [...matches.filter(preferred), ...matches.filter(entry => !preferred(entry))] : matches;
  const sourceNotice = noticeOf(source);
  const notice = first ? sourceNotice : undefined;
  const empty = !query && ordered.length === 0 && !sourceNotice
    ? (group.entries.length > 0 && copy.noneAllowed ? copy.noneAllowed(slot.label) : copy.empty) : undefined;
  const loaded = value.groups.some(other => other.source === group.source && other.entries.some(entry => entry.state === 'loaded'));
  const hasNote = first && source?.note !== undefined && (!loaded || !hasLoadedRow);
  return {
    id: group.id, source: group.source, title: copy.title ?? group.title ?? group.id, hint: copy.hint ?? group.hint,
    note: hasNote ? { text: source.note, loaded } : undefined, notice, replaced: Boolean(notice) && ordered.length === 0,
    empty, rows: ordered.map(entry => rowOf(entry, draft, slot.id)),
  };
}

/** Search the selected role's choices across all sources or one filter. */
function candidatesOf(value, hero, edits, ui = {}) {
  const draft = draftOf(value, hero, edits);
  const slot = slotOf(draft.active);
  const filter = FILTERS.includes(ui.filter) ? ui.filter : 'all';
  const query = ui.query ?? '';
  const base = { slot: slot.id, heading: slot.candidates, query, filter };
  if (!value) return { ...base, loading: true, none: undefined, groups: [], filters: [], noMatch: undefined };

  const ordered = [...PRIMARY_GROUPS.flatMap(id => value.groups.filter(group => group.id === id)),
    ...value.groups.filter(group => !PRIMARY_GROUPS.includes(group.id))];
  const buckets = Object.fromEntries(FILTERS.slice(1).map(id => [id, ordered.filter(group => filterOf(group) === id)]));
  buckets.all = FILTERS.slice(1).flatMap(id => buckets[id]);
  const count = group => group.entries.filter(entry => entry.slots.includes(slot.id)).length;
  const filters = FILTERS.map(id => ({ id, label: D.filters[id], count: buckets[id].reduce((sum, group) => sum + count(group), 0) }));

  const text = query.trim();
  const shown = buckets[filter];
  const loaded = new Set(shown.filter(group => group.entries.some(entry =>
    entry.state === 'loaded' && entry.slots.includes(slot.id) && matchesQuery(entry, text))).map(group => group.source));
  const seen = new Set();
  const groups = shown.map(group => {
    const first = !seen.has(group.source);
    seen.add(group.source);
    return groupOf(value, draft, slot, group, { first, query: text, hasLoadedRow: loaded.has(group.source) });
  }).filter(group => group.empty || group.rows.length > 0 || group.notice);

  const none = slot.none ? { label: slot.none, hint: slot.noneHint, current: draft.picks[slot.id] === null } : undefined;
  const noMatch = text && groups.every(group => group.rows.length === 0) ? D.noMatch(text)
    : groups.length === 0 && !none ? D.noResult : undefined;
  return { ...base, loading: false, none, groups, filters, noMatch };
}

// ---- the footer, the description, the button ------------------------------------------------

function descriptionOf(hero, narrow = false) {
  if (narrow) return hero ? D.descriptionNarrowDefault : D.descriptionNarrowSession;
  return hero ? D.descriptionDefault : D.descriptionSession;
}

/** The status line of the footer: `kind` is 'error' (an alert), or 'info'. */
function footerOf(value, hero, edits, snapshot = {}, { busy = false } = {}) {
  if (!value) return { kind: 'info', text: '' };
  if (snapshot.error) return { kind: 'error', text: ERRORS[snapshot.error] ?? ERRORS.save, reload: snapshot.error === 'conflict' || snapshot.error === 'load' };
  if (snapshot.saving) return { kind: 'info', text: D.saving };
  const draft = draftOf(value, hero, edits);
  if (busy) return { kind: 'info', text: D.footerBusy };
  if (draft.proposed.size > 0) return { kind: 'info', text: hero ? D.footerProposalDefault : D.footerProposalSession };
  if (isDirty(draft)) return { kind: 'info', text: hero ? D.footerDirtyDefault : D.footerDirtySession };
  return { kind: 'info', text: hero ? D.footerDefault : D.footerSession };
}

/** The notice that stands in the list when the state could not be read at all. */
function loadNoticeOf(snapshot) {
  return snapshot?.error && !snapshot.value ? { source: 'load', status: 'error', message: ERRORS[snapshot.error] ?? ERRORS.load } : undefined;
}

/** What the composer's button says, and how it describes itself to a screen reader. */
function buttonModel(snapshot, hero) {
  const value = snapshot?.value;
  if (!value) {
    return snapshot?.status === 'error' ? { kind: 'error', text: B.title, tooltip: B.failed, ariaLabel: `${B.title}: ${B.failed} ${B.open}` }
      : { kind: 'loading', text: B.loading, tooltip: B.loading, ariaLabel: `${B.title}: ${B.loading}` };
  }
  const saved = savedPairOf(value, hero);
  if (!saved) return { kind: 'unchosen', text: B.unchosen, tooltip: B.unchosen, ariaLabel: `${B.title}: ${B.unchosen}. ${B.open}` };
  const parts = SLOTS.map(slot => {
    const id = saved[slot.id] ?? (slot.required ? undefined : null);
    const choice = resolveChoice(value, slot.id, id);
    const entry = choice.entry;
    const short = id === null ? B.single : entry ? shortName(entry) : shortNameOfId(id ?? '');
    const title = entry ? displayName(entry) : undefined;
    const full = id === null ? B.noneAria : title ? `${title}${entry.kind === 'role' && entry.label !== title ? ` (${D.roleRoute(entry.label)})` : ''}` : nameOfId(id ?? '');
    const model = entry?.kind === 'role' ? entry.targetKey ?? id : id;
    const problem = choice.status === 'gone' ? B.goneTip(nameOfId(id)) : choice.status === 'blocked' ? B.blockedTip(entry.label) : undefined;
    return { slot, short, full, problem, model, none: id === null };
  });
  const [first, ...others] = parts;
  const assignment = others.length === 1 && others[0].none ? `${first.short} · ${B.single}`
    : first.model && others.every(part => part.model === first.model) ? first.short : parts.map(part => part.short).join(' → ');
  const text = `${B.title} · ${assignment}`;
  const problems = parts.map(part => part.problem).filter(Boolean);
  const described = parts.map(part => `${part.slot.label} ${part.full}`).join(', ');
  return {
    kind: problems.length > 0 ? 'problem' : 'pair', text, warning: problems.length > 0,
    tooltip: problems.length > 0 ? problems.join('. ') : described,
    ariaLabel: `${B.title}: ${described}${problems.length > 0 ? `. ${problems.join('. ')}` : ''}. ${B.open}`,
  };
}

module.exports = {
  savedPairOf, indexOfState, resolveChoice, draftOf, effortOf, pairOf, isDirty, canApply, pick, effort, activate,
  cardOf, cardsOf, candidatesOf, descriptionOf, footerOf, loadNoticeOf, buttonModel, slotWord,
};
