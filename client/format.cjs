'use strict';

// Pure text helpers: how a number, a name or a fact reads in the dialog and on the button.
const { TIERS, ENGINES } = require('./strings.cjs');

// Decimal thousands, as the catalog names its models: 262K, 524K, 1M. Both 1,000,000 and
// 1,048,576 read 1M; above that one decimal with a comma (1,5M).
function contextText(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens < 1000) return String(tokens);
  const thousands = Math.round(tokens / 1000);
  if (thousands < 1000) return `${thousands}K`;
  return `${(Math.round(tokens / 1e5) / 10).toString().replace('.', ',')}M`;
}

/** "≈ 193 tok/s" from a measured speed, else the catalog's tier word, else undefined. */
function speedText(entry) {
  if (Number.isFinite(entry?.speedTps) && entry.speedTps > 0) return `≈ ${Math.round(entry.speedTps)} tok/s`;
  return TIERS[entry?.speedTier];
}

function engineText(engine) {
  return typeof engine === 'string' && engine !== '' ? ENGINES[engine] ?? engine : undefined;
}

/** The facts of an entry in the order of the dialog: context, speed, images, engine. */
function factParts(entry) {
  const context = contextText(entry?.context);
  return [context && `${context} Kontext`, speedText(entry), entry?.vision === true ? 'Bilder' : undefined, engineText(entry?.engine)].filter(Boolean);
}

const factsText = entry => factParts(entry).join(' · ');

function ellipsize(text, max) {
  const chars = [...String(text)];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** The part of a selection id a person knows: the role name, the endpoint id, or the model key. */
function nameOfId(id) {
  const colon = String(id).indexOf(':');
  return colon < 0 ? String(id) : String(id).slice(colon + 1);
}

/** Model names take precedence over routing IDs in the picker. */
function displayName(entry) {
  return entry.kind === 'role' ? entry.targetLabel || entry.targetKey || entry.label : entry.label;
}

// A direct model's name retains its distinguishing second part. The pill for an IB role
// uses the model's first name segment, with the precise assignments in its accessible name.
function shortName(entry) {
  if (!entry) return '';
  if (entry.kind === 'role') return ellipsize(displayName(entry).replace(/^HB · /, '').split(' · ')[0], 24);
  if (entry.kind !== 'model') return entry.label;
  const [first, second] = entry.label.replace(/^HB · /, '').split(' · ');
  if (second === undefined || `${first} · ${second}`.length <= 24) return second === undefined ? ellipsize(first, 24) : `${first} · ${second}`;
  return second.length <= 14 ? `${ellipsize(first, 24 - 3 - second.length)} · ${second}` : ellipsize(`${first} · ${second}`, 24);
}

/** A saved id that the state does not list: the best name there is. */
const shortNameOfId = id => ellipsize(nameOfId(id), 24);

/** Search identity, display name and configured capabilities, in any word order. */
function matchesQuery(entry, query) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [entry.label, entry.id, entry.targetLabel, entry.targetKey, entry.engine, factsText(entry)].filter(Boolean).join(' ').toLowerCase();
  return words.every(word => haystack.includes(word));
}

module.exports = { contextText, speedText, engineText, factParts, factsText, ellipsize, nameOfId, displayName, shortName, shortNameOfId, matchesQuery };
