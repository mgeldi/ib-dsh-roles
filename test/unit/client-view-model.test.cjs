const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('../../client/view-model.cjs');
const { SLOTS } = require('../../client/strings.cjs');

const dir = join(__dirname, '../fixtures');
const fixture = name => JSON.parse(readFileSync(join(dir, `state-${name}.json`), 'utf8'));
const NAMES = readdirSync(dir).filter(name => /^state-.+\.json$/.test(name)).map(name => name.replace(/^state-|\.json$/g, ''));
const group = (state, id) => state.groups.find(candidate => candidate.id === id);
const viewGroup = (view, id) => view.groups.find(candidate => candidate.id === id);
const rowIds = group => group.rows.map(row => row.id);
const pairOf = (state, edits = {}, hero = false) => vm.pairOf(vm.draftOf(state, hero, edits));

test('every fixture of P1 becomes a complete view model', () => {
  assert.equal(NAMES.length, 8);
  for (const name of NAMES) {
    const state = fixture(name);
    const cards = vm.cardsOf(state, false, {});
    assert.deepEqual(cards.map(card => card.id), ['orchestrator', 'implementer'], name);
    assert.equal(cards.filter(card => card.active).length, 1, name);
    for (const slot of ['orchestrator', 'implementer']) {
      const view = vm.candidatesOf(state, false, { active: slot }, {});
      assert.ok(view.heading.startsWith('Modell für '), name);
      assert.deepEqual(view.filters.map(filter => filter.id), ['all', 'roles', 'models', 'endpoints'], name);
    }
    const button = vm.buttonModel({ status: 'ready', value: state }, false);
    assert.ok(button.text && button.ariaLabel && button.tooltip, name);
    assert.ok(vm.footerOf(state, false, {}, {}, {}).text !== undefined, name);
  }
});

test('roles first: display the model before its routing name and keep the row facts', () => {
  const state = fixture('roles');
  const [orchestrator, implementer] = vm.cardsOf(state, false, {});
  assert.deepEqual([orchestrator.status, orchestrator.title, orchestrator.route, orchestrator.facts], ['ok', 'HB · Swift 1.5 IQ3_S Strata · YaRN 1M', 'planner', '1M Kontext · ≈ 206 tok/s · Bilder · Strata']);
  assert.deepEqual([implementer.status, implementer.title, implementer.route], ['ok', 'HB · Qwen 27B AWQ+GPTQ · 262K · NVFP4 KV · Vision', 'coder']);
  assert.equal(orchestrator.active, true);
  assert.match(orchestrator.explain, /Plant, delegiert/);
  assert.match(implementer.explain, /^Bearbeitet delegierte Aufgaben/);
  const view = vm.candidatesOf(state, false, {}, {});
  assert.deepEqual(view.groups.map(g => g.id), ['ib-roles', 'ib-models', 'endpoints']);
  assert.equal(view.none, undefined, 'only the Implementer has a "none" row');
  const [roles] = view.groups;
  assert.equal(roles.title, 'Rollen aus Inference Brain');
  assert.equal(roles.note, undefined, 'the loaded row already shows its state');
  assert.deepEqual(rowIds(roles), group(state, 'ib-roles').entries.map(entry => entry.id));
  assert.equal(roles.rows.length, 4);
  const reviewer = roles.rows.find(row => row.id === 'role:reviewer');
  assert.equal(reviewer.selectable, false);
  assert.equal(reviewer.reason, 'Modus thinking wird in dieser Einrichtung nicht angewendet');
  assert.deepEqual(reviewer.state, { tone: 'sleeping', text: 'schläft' });
  const planner = roles.rows.find(row => row.id === 'role:planner');
  assert.deepEqual(planner.tags, ['Orchestrator']);
  assert.equal(planner.current, true);
  assert.deepEqual(roles.rows.find(row => row.id === 'role:coder').tags, ['Implementer']);
  assert.equal(planner.label, orchestrator.title);
  assert.equal(planner.route, 'planner');
  assert.equal(view.filter, 'all');
  assert.deepEqual(view.filters.map(filter => filter.count), [11, 4, 4, 3]);
});

test('the local model filter is always available, also when there are no configured roles', () => {
  const state = fixture('no-roles');
  const view = vm.candidatesOf(state, false, {}, {});
  assert.equal(view.groups[0].empty, 'Noch keine Rollen in Inference Brain angelegt.');
  assert.equal(view.groups[0].rows.length, 0);
  assert.equal(view.groups[1].id, 'ib-models');
  assert.equal(view.groups[1].rows.length, 4);
  const local = vm.candidatesOf(state, false, {}, { filter: 'models' });
  assert.deepEqual(local.groups.map(group => group.id), ['ib-models']);
  assert.equal(vm.candidatesOf(state, false, {}, { filter: 'invalid' }).filter, 'all');
});

test('one search finds model facts, routing IDs and endpoints within the selected source', () => {
  const state = fixture('roles');
  const search = (query, filter) => vm.candidatesOf(state, false, {}, { query, filter });
  assert.deepEqual(search('coder 262k ninfer', 'roles').groups.flatMap(rowIds), ['role:coder']);
  assert.deepEqual(search('planner', 'roles').groups.flatMap(rowIds), ['role:planner']);
  assert.deepEqual(search('opus', 'all').groups.flatMap(rowIds), ['cloud:opus-5-5']);
  assert.equal(search('opus', 'models').noMatch, 'Kein Modell passt zu „opus“.');
  const local = search('262K', 'models');
  assert.ok(local.groups[0].rows.length > 0);
  assert.equal(local.noMatch, undefined);
  const noMatches = search('  zzz  ', 'all');
  assert.equal(noMatches.noMatch, 'Kein Modell passt zu „zzz“.');
  assert.equal(noMatches.groups.length, 0);
});

test('Inference Brain down: one notice replaces the group, the endpoints stay, the choice is "not checkable"', () => {
  const state = fixture('ib-down');
  const cards = vm.cardsOf(state, false, {});
  for (const card of cards) { assert.equal(card.status, 'unverifiable'); assert.equal(card.hint, 'gespeichert, gerade nicht prüfbar'); }
  assert.deepEqual(cards.map(card => card.title), ['planner', 'coder']);
  const view = vm.candidatesOf(state, false, {}, {});
  const [roles, endpoints] = view.groups;
  assert.equal(roles.replaced, true);
  assert.deepEqual(roles.notice, { source: 'ib', status: 'down', message: 'Inference Brain antwortet nicht.', hint: 'Rollen und Modelle aus Inference Brain lassen sich gerade nicht laden.' });
  assert.equal(endpoints.rows.length, 2);
  assert.equal(view.groups.filter(group => group.notice?.source === 'ib').length, 1);
  const local = vm.candidatesOf(state, false, {}, { filter: 'models', query: 'swift' });
  assert.equal(local.groups[0].notice.source, 'ib', 'the source failure stays visible in the selected filter');
  assert.equal(local.groups[0].empty, undefined);
  const button = vm.buttonModel({ status: 'ready', value: state }, false);
  assert.equal(button.warning, false, 'a stopped daemon is normal');
  assert.equal(button.text, 'Rollen · planner → coder');
  // an unchanged saved choice stays; a new endpoint choice for the Orchestrator can be applied
  const edits = vm.pick(state, false, {}, 'orchestrator', 'cloud:opus-5-5');
  assert.deepEqual(pairOf(state, edits), { orchestrator: 'cloud:opus-5-5', implementer: 'role:coder' });
  assert.equal(vm.canApply(state, false, edits), true);
  assert.equal(vm.canApply(state, false, {}), false);
});

test('a source in error puts a notice over its group and keeps the entries of the last good read', () => {
  const state = fixture('file-broken');
  const endpoints = viewGroup(vm.candidatesOf(state, false, {}, {}), 'endpoints');
  assert.equal(endpoints.notice.source, 'cloud');
  assert.equal(endpoints.notice.message, 'model-endpoints.yaml enthält einen Fehler: endpoints[1].models[0].context: fehlt.');
  assert.equal(endpoints.replaced, false);
  assert.equal(endpoints.rows.length, 2);
});

test('a choice that is gone: marked, made active, the button warns', () => {
  const state = fixture('choice-gone');
  const [orchestrator, implementer] = vm.cardsOf(state, false, {});
  assert.equal(orchestrator.status, 'ok');
  assert.deepEqual([implementer.status, implementer.title, implementer.warning, implementer.hint], ['gone', 'coder', 'nicht mehr vorhanden', 'Bitte neu wählen.']);
  assert.equal(implementer.active, true, 'the card of the gone choice is active when the dialog opens');
  const button = vm.buttonModel({ status: 'ready', value: state }, false);
  assert.equal(button.warning, true);
  assert.equal(button.kind, 'problem');
  assert.match(button.tooltip, /coder ist nicht mehr vorhanden/);
  // changing the other slot keeps the gone choice and is allowed: the host takes an unchanged slot
  const edits = vm.pick(state, false, {}, 'orchestrator', 'cloud:sonnet-5-5');
  assert.equal(vm.canApply(state, false, edits), true);
  assert.deepEqual(pairOf(state, edits), { orchestrator: 'cloud:sonnet-5-5', implementer: 'role:coder' });
});

test('a missing key names the reference; the entry cannot be chosen', () => {
  const state = fixture('key-missing');
  const [orchestrator] = vm.cardsOf(state, false, {});
  assert.equal(orchestrator.status, 'blocked');
  assert.equal(orchestrator.warning, 'Schlüssel fehlt: ANTHROPIC_API_KEY');
  const row = viewGroup(vm.candidatesOf(state, false, {}, {}), 'endpoints').rows[0];
  assert.equal(row.selectable, false);
  assert.equal(row.reason, 'Schlüssel fehlt: ANTHROPIC_API_KEY');
  const edits = vm.pick(state, false, {}, 'orchestrator', 'cloud:sonnet-5-5');
  assert.deepEqual(edits, {}, 'a click on it changes nothing');
  assert.equal(vm.buttonModel({ status: 'ready', value: state }, false).warning, true);
});

test('the proposal: two roles named like the slots, only without a pair and without a default', () => {
  const state = fixture('no-pair');
  const draft = vm.draftOf(state, false, {});
  assert.deepEqual(draft.picks, { orchestrator: 'role:orchestrator', implementer: 'role:implementer' });
  assert.deepEqual([...draft.proposed], ['orchestrator', 'implementer']);
  assert.equal(vm.canApply(state, false, {}), true);
  assert.equal(vm.footerOf(state, false, {}, {}, {}).text, 'Vorschlag aus IB-Rollen · Gilt für diese und neue Unterhaltungen.');
  assert.deepEqual(vm.cardsOf(state, false, {}).map(card => card.tag), ['Vorschlag', 'Vorschlag']);
  // a change takes its slot out of the proposal
  const edits = vm.pick(state, false, {}, 'implementer', null);
  assert.deepEqual([...vm.draftOf(state, false, edits).proposed], ['orchestrator']);
  // a conversation that has a default but no pair is not pre-filled, and a proposal needs both roles to be usable
  const withDefault = fixture('no-pair'); withDefault.defaults = { orchestrator: 'role:planner', implementer: null };
  assert.deepEqual(vm.draftOf(withDefault, false, {}).picks, {});
  const half = fixture('no-pair'); half.groups[0].entries.pop();
  assert.deepEqual(vm.draftOf(half, false, {}).picks, {});
});

test('nothing chosen: the Implementer waits, the first Orchestrator choice makes it active, no choice means one agent', () => {
  const state = fixture('no-roles'); state.pair = null; state.defaults = null;
  let [orchestrator, implementer] = vm.cardsOf(state, false, {});
  assert.deepEqual([orchestrator.status, orchestrator.title, implementer.status, implementer.title, implementer.locked], ['empty', 'Noch nicht gewählt', 'waiting', 'Erst den Orchestrator wählen', true]);
  assert.equal(vm.canApply(state, false, {}), false);
  assert.deepEqual(vm.pick(state, false, {}, 'implementer', 'role:planner'), {}, 'a locked slot takes no choice');
  assert.deepEqual(vm.activate(state, false, {}, 'implementer'), {}, 'and cannot be made active');
  const edits = vm.pick(state, false, {}, 'orchestrator', 'cloud:opus-5-5');
  assert.equal(vm.draftOf(state, false, edits).active, 'implementer', 'the Implementer card becomes active by itself');
  [orchestrator, implementer] = vm.cardsOf(state, false, edits);
  assert.deepEqual([orchestrator.status, implementer.status, implementer.locked, implementer.hint], ['ok', 'empty', false, 'Optional. Ohne Auswahl übernimmt der Orchestrator.']);
  assert.equal(vm.canApply(state, false, edits), true);
  assert.deepEqual(pairOf(state, edits), { orchestrator: 'cloud:opus-5-5', implementer: null });
  // a saved pair does not advance: it stays on the slot the person is editing
  assert.equal(vm.draftOf(fixture('roles'), false, vm.pick(fixture('roles'), false, {}, 'orchestrator', 'role:coder')).active, 'orchestrator');
});

test('"Kein separates Modell": only the optional slot has it', () => {
  const state = fixture('roles');
  const view = vm.candidatesOf(state, false, { active: 'implementer' }, {});
  assert.deepEqual(view.none, { label: 'Kein separates Modell', hint: 'Der Orchestrator arbeitet allein.', current: false });
  const edits = vm.pick(state, false, { active: 'implementer' }, 'implementer', null);
  assert.equal(vm.candidatesOf(state, false, edits, {}).none.current, true);
  const [, card] = vm.cardsOf(state, false, edits);
  assert.deepEqual([card.status, card.title, card.explain, card.tag], ['none', 'Kein separates Modell', 'Der Orchestrator setzt selbst um. Delegation ist deaktiviert.', 'geändert']);
  assert.deepEqual(pairOf(state, edits), { orchestrator: 'role:planner', implementer: null });
  assert.deepEqual(vm.pick(state, false, {}, 'orchestrator', null), {}, 'the Orchestrator is required');
  assert.equal(vm.buttonModel({ status: 'ready', value: state }, false).text, 'Rollen · Swift 1.5 IQ3_S Strata → Qwen 27B AWQ+GPTQ');
  const single = fixture('roles'); single.pair.implementer = null;
  assert.equal(vm.buttonModel({ status: 'ready', value: single }, false).text, 'Rollen · Swift 1.5 IQ3_S Strata · Einzelagent');
});

test('the slots filter: an endpoint is listed for the slots it declares', () => {
  const roles = fixture('roles');
  const listed = slot => rowIds(viewGroup(vm.candidatesOf(roles, false, { active: slot }, {}), 'endpoints'));
  assert.deepEqual(listed('orchestrator'), ['cloud:opus-5-5', 'cloud:sonnet-5-5', 'cloud:lab-coder']);
  assert.deepEqual(listed('implementer'), ['cloud:lab-coder']);
  // and none allowed is one line, not an empty box
  const down = fixture('ib-down');
  const endpoints = vm.candidatesOf(down, false, { active: 'implementer' }, {}).groups.find(g => g.id === 'endpoints');
  assert.equal(endpoints.rows.length, 0);
  assert.equal(endpoints.empty, 'Für den Implementer ist kein Endpunkt freigegeben.');
  const none = fixture('ib-down'); none.groups.find(g => g.id === 'endpoints').entries = [];
  assert.equal(vm.candidatesOf(none, false, { active: 'implementer' }, {}).groups.find(g => g.id === 'endpoints').empty, 'Keine weiteren Endpunkte deklariert.');
  // an entry of a slot it does not allow cannot be picked
  assert.deepEqual(vm.pick(roles, false, {}, 'implementer', 'cloud:opus-5-5'), {});
  assert.notDeepEqual(vm.pick(roles, false, {}, 'implementer', 'cloud:lab-coder'), {});
});

test('roles named like the slot come first for that slot, nothing else is inferred', () => {
  const state = fixture('roles');
  const roles = group(state, 'ib-roles');
  roles.entries = ['alpha', 'implementer-27b', 'beta', 'implementer', 'implementerx', 'orchestrator.long'].map(name => ({ ...roles.entries[0], id: `role:${name}`, label: name }));
  const order = slot => rowIds(vm.candidatesOf(state, false, { active: slot }, {}).groups[0]).map(id => id.slice(5));
  assert.deepEqual(order('implementer'), ['implementer-27b', 'implementer', 'alpha', 'beta', 'implementerx', 'orchestrator.long']);
  assert.deepEqual(order('orchestrator'), ['orchestrator.long', 'alpha', 'implementer-27b', 'beta', 'implementer', 'implementerx']);
  assert.ok(vm.slotWord('implementer.v2', 'implementer') && !vm.slotWord('implementer2', 'implementer'));
});

test('one entry may fill both slots; the compact tag keeps both names accessible', () => {
  const state = fixture('roles');
  const edits = vm.pick(state, false, {}, 'implementer', 'role:planner');
  assert.deepEqual(pairOf(state, edits), { orchestrator: 'role:planner', implementer: 'role:planner' });
  const planner = vm.candidatesOf(state, false, edits, {}).groups[0].rows.find(row => row.id === 'role:planner');
  assert.deepEqual(planner.tags, ['Beide Rollen']);
  assert.match(planner.ariaLabel, /Orchestrator, Implementer/);
});

test('apply is possible only for a change, with an Orchestrator, outside busy and saving', () => {
  const state = fixture('roles');
  assert.equal(vm.canApply(state, false, {}), false, 'nothing changed');
  const edits = vm.pick(state, false, {}, 'orchestrator', 'role:coder');
  assert.equal(vm.canApply(state, false, edits), true);
  assert.equal(vm.canApply(state, false, edits, { busy: true }), false);
  assert.equal(vm.canApply(state, false, edits, { saving: true }), false);
  assert.equal(vm.canApply(null, false, edits), false);
  // choosing the saved value again is no change
  const back = vm.pick(state, false, edits, 'orchestrator', 'role:planner');
  assert.equal(vm.canApply(state, false, back), false);
  assert.equal(vm.draftOf(state, false, back).edited.size, 0);
  // a role that cannot be used is not pickable
  assert.deepEqual(vm.pick(state, false, {}, 'orchestrator', 'role:reviewer'), {});
  assert.deepEqual(vm.pick(state, false, {}, 'orchestrator', 'role:archivist'), {});
  assert.deepEqual(vm.pick(state, false, {}, 'orchestrator', 'no-such-id'), {});
});

test('the working conversation and the footer line', () => {
  const state = fixture('busy');
  assert.equal(vm.footerOf(state, false, {}, {}, { busy: true }).text, 'Die Unterhaltung arbeitet. „Übernehmen“ ist gesperrt.');
  const roles = fixture('roles');
  assert.equal(vm.footerOf(roles, false, {}, {}, {}).text, 'Gilt für diese und neue Unterhaltungen.');
  assert.equal(vm.footerOf(roles, true, {}, {}, {}).text, 'Gilt für neue Unterhaltungen.');
  assert.equal(vm.footerOf(roles, false, vm.pick(roles, false, {}, 'orchestrator', 'role:coder'), {}, {}).text, 'Ungespeichert · Gilt für diese und neue Unterhaltungen.');
  assert.deepEqual(vm.footerOf(roles, false, {}, { saving: true }, {}), { kind: 'info', text: 'Auswahl wird gespeichert …' });
  assert.deepEqual(vm.footerOf(roles, false, {}, { error: 'conflict' }, {}), { kind: 'error', text: 'Die Auswahl wurde inzwischen geändert. Bitte neu laden.', reload: true });
  assert.deepEqual(vm.footerOf(roles, false, {}, { error: 'busy' }, {}), { kind: 'error', text: 'Die Unterhaltung arbeitet noch. Auswahl nach Abschluss erneut versuchen.', reload: false });
  assert.equal(vm.footerOf(roles, false, {}, { error: 'save' }, {}).text, 'Die Auswahl konnte nicht gespeichert werden. Bitte erneut versuchen.');
  assert.match(vm.descriptionOf(false), /für diese Unterhaltung/);
  assert.match(vm.descriptionOf(true), /für neue Unterhaltungen/);
});

test('the start screen shows the default when it has no pair of its own', () => {
  const state = fixture('roles'); state.pair = null;
  assert.equal(vm.savedPairOf(state, false), null);
  assert.deepEqual(vm.savedPairOf(state, true), state.defaults);
  assert.equal(vm.buttonModel({ status: 'ready', value: state }, true).text, 'Rollen · Swift 1.5 IQ3_S Strata → Qwen 27B AWQ+GPTQ');
  assert.equal(vm.buttonModel({ status: 'ready', value: state }, false).text, 'Rollen wählen');
});

test('the button: loading, failed, unchosen, pair, direct models, endpoint; names for a screen reader', () => {
  assert.deepEqual(vm.buttonModel({ status: 'loading', value: null }, false).text, 'Rollen …');
  assert.equal(vm.buttonModel({ status: 'error', value: null }, false).tooltip, 'Rollen konnten nicht geladen werden.');
  assert.equal(vm.buttonModel({ status: 'ready', value: fixture('no-pair') }, false).text, 'Rollen wählen');
  const pair = vm.buttonModel({ status: 'ready', value: fixture('roles') }, false);
  assert.equal(pair.text, 'Rollen · Swift 1.5 IQ3_S Strata → Qwen 27B AWQ+GPTQ');
  assert.equal(pair.ariaLabel, 'Rollen: Orchestrator HB · Swift 1.5 IQ3_S Strata · YaRN 1M (Rolle planner), Implementer HB · Qwen 27B AWQ+GPTQ · 262K · NVFP4 KV · Vision (Rolle coder). Dialog öffnen');
  const direct = vm.buttonModel({ status: 'ready', value: fixture('no-roles') }, false);
  assert.equal(direct.text, 'Rollen · Swift 1.5 IQ3_S… · 262K → Qwen 27B AWQ+GPTQ · 262K');
  const endpoint = fixture('roles'); endpoint.pair = { orchestrator: 'cloud:opus-5-5', implementer: null };
  assert.equal(vm.buttonModel({ status: 'ready', value: endpoint }, false).text, 'Rollen · Claude Opus 5.5 · xhigh · Einzelagent');
  assert.equal(vm.buttonModel({ status: 'ready', value: fixture('ib-down') }, false).ariaLabel, 'Rollen: Orchestrator planner, Implementer coder. Dialog öffnen');
  const shared = fixture('roles');
  shared.pair.implementer = shared.pair.orchestrator;
  const sharedButton = vm.buttonModel({ status: 'ready', value: shared }, false);
  assert.equal(sharedButton.text, 'Rollen · Swift 1.5 IQ3_S Strata');
  assert.match(sharedButton.ariaLabel, /Orchestrator .*Implementer /);
});

test('additional sources stay visible under their source category and keep their recovery behavior', () => {
  const state = fixture('roles');
  state.sources.push({ id: 'lab', status: 'ok' });
  const mine = (id, tier, title) => ({ id, source: 'lab', tier, title, hint: `${title} hint`, entries: [{ id: `lab:${id}`, kind: 'endpoint', label: `Lab ${id}`, slots: ['orchestrator'], selectable: true }] });
  // The known groups stay pinned even if another source arrives first.
  state.groups = [mine('extra', 'candidates', 'Lab extra'), ...state.groups, mine('deep', 'all', 'Lab deep')];
  const view = vm.candidatesOf(state, false, {}, {});
  assert.deepEqual(view.groups.map(g => g.id), ['ib-roles', 'ib-models', 'endpoints', 'extra', 'deep']);
  assert.equal(viewGroup(view, 'extra').title, 'Lab extra');
  assert.equal(viewGroup(view, 'extra').hint, 'Lab extra hint');
  assert.deepEqual(vm.candidatesOf(state, false, {}, { filter: 'endpoints' }).groups.map(g => g.id), ['endpoints', 'extra', 'deep']);
  assert.notDeepEqual(vm.pick(state, false, {}, 'orchestrator', 'lab:extra'), {});
  // a saved id of that source whose source is down reads "not checkable", whose source is up reads "gone"
  state.pair = { orchestrator: 'lab:nothing', implementer: null };
  assert.equal(vm.cardsOf(state, false, {})[0].status, 'gone');
  state.sources.find(s => s.id === 'lab').status = 'down';
  assert.equal(vm.cardsOf(state, false, {})[0].status, 'unverifiable');
});

test('the view model is pure: it never changes the state it is given', () => {
  for (const name of NAMES) {
    const state = fixture(name);
    const frozen = JSON.stringify(state);
    vm.cardsOf(state, false, {}); vm.candidatesOf(state, false, { active: 'implementer' }, { filter: 'models', query: 'x' }); vm.buttonModel({ status: 'ready', value: state }, false);
    vm.canApply(state, false, vm.pick(state, false, {}, 'orchestrator', 'cloud:opus-5-5'));
    assert.equal(JSON.stringify(state), frozen, name);
  }
});

// The reasoning levels, like the harness variant "effort": the saved Orchestrator is an endpoint
// that offers levels, the saved Implementer is a role that offers none. `stale` saves a level the
// entry does not offer any more.
const effortState = ({ stale = false } = {}) => {
  const state = fixture('roles');
  const endpoints = group(state, 'endpoints');
  const opus = endpoints.entries.find(entry => entry.id === 'cloud:opus-5-5');
  opus.efforts = stale ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh'];
  opus.defaultEffort = 'medium';
  endpoints.entries.find(entry => entry.id === 'cloud:lab-coder').efforts = ['off', 'max', 'turbo'];
  state.pair = { orchestrator: 'cloud:opus-5-5', implementer: 'role:coder', ...(stale ? { efforts: { orchestrator: 'xhigh' } } : {}) };
  state.defaults = state.pair;
  return state;
};
const slot = id => SLOTS.find(candidate => candidate.id === id);

test('the draft carries a level: the edit, else the saved level while the pick is unchanged', () => {
  const stale = effortState({ stale: true });
  assert.deepEqual(vm.draftOf(stale, false, {}).efforts, { orchestrator: 'xhigh' }, 'the saved level travels while the pick is unchanged');
  const edits = vm.effort(stale, false, {}, 'orchestrator', 'high');
  assert.deepEqual(vm.draftOf(stale, false, edits).efforts, { orchestrator: 'high' });
  const plain = effortState();
  assert.deepEqual(vm.draftOf(plain, false, {}).efforts, {}, 'a slot without a level has no key');
  const noLevels = vm.pick(plain, false, {}, 'orchestrator', 'cloud:sonnet-5-5');
  assert.equal(vm.effortOf(plain, vm.draftOf(plain, false, noLevels), slot('orchestrator')), undefined, 'an entry that offers no levels shows none');
  // a really changed pick drops the slot's level edit: the new entry's default applies
  const dropped = vm.pick(stale, false, { efforts: { orchestrator: 'high' } }, 'orchestrator', 'cloud:lab-coder');
  assert.deepEqual(dropped.efforts, {});
  assert.equal(vm.effortOf(stale, vm.draftOf(stale, false, dropped), slot('orchestrator')), 'off', 'without a default the first offered level shows');
  // the same pick keeps the edit
  const kept = vm.pick(stale, false, { efforts: { orchestrator: 'high' } }, 'orchestrator', 'cloud:opus-5-5');
  assert.deepEqual(kept.efforts, { orchestrator: 'high' });
});

test('pairOf sends the levels only when the draft holds one', () => {
  const plain = effortState();
  assert.deepEqual(pairOf(plain), { orchestrator: 'cloud:opus-5-5', implementer: 'role:coder' });
  const edits = vm.effort(plain, false, {}, 'orchestrator', 'high');
  assert.deepEqual(pairOf(plain, edits), { orchestrator: 'cloud:opus-5-5', implementer: 'role:coder', efforts: { orchestrator: 'high' } });
  // an unchanged stale level travels along when the other slot changes
  const stale = effortState({ stale: true });
  const changed = vm.pick(stale, false, {}, 'implementer', 'role:planner');
  assert.deepEqual(pairOf(stale, changed), { orchestrator: 'cloud:opus-5-5', implementer: 'role:planner', efforts: { orchestrator: 'xhigh' } });
});

test('a changed level is a change; an unoffered level cannot be applied; an unchanged stale level stays allowed', () => {
  const state = effortState();
  assert.equal(vm.isDirty(vm.draftOf(state, false, {})), false);
  const edits = vm.effort(state, false, {}, 'orchestrator', 'high');
  assert.equal(vm.isDirty(vm.draftOf(state, false, edits)), true, 'a level that differs from the saved one counts as a change');
  assert.equal(vm.canApply(state, false, edits), true);
  // a level the entry does not offer: effort() refuses it, and a draft that holds it anyway cannot be applied
  assert.deepEqual(vm.effort(state, false, {}, 'orchestrator', 'no-such-level'), {});
  assert.equal(vm.canApply(state, false, { efforts: { orchestrator: 'no-such-level' } }), false);
  assert.equal(vm.canApply(state, false, { efforts: { orchestrator: 'low' } }), true, 'a level the entry offers is allowed');
  // the unchanged stale level stays allowed like an unchanged pick
  const stale = effortState({ stale: true });
  assert.equal(vm.isDirty(vm.draftOf(stale, false, {})), false, 'the stale level alone is no change');
  assert.equal(vm.canApply(stale, false, {}), false);
  const change = vm.pick(stale, false, {}, 'implementer', 'role:planner');
  assert.equal(vm.canApply(stale, false, change), true);
  // a slot whose entry offers no levels takes no level; a blocked or gone entry takes none either
  assert.deepEqual(vm.effort(state, false, {}, 'implementer', 'high'), {}, 'the role offers no levels');
  const blocked = fixture('roles'); blocked.pair = { orchestrator: 'role:reviewer', implementer: 'role:coder' };
  assert.deepEqual(vm.effort(blocked, false, {}, 'orchestrator', 'high'), {});
  const gone = fixture('roles'); gone.pair = { orchestrator: 'cloud:nope', implementer: 'role:coder' };
  assert.deepEqual(vm.effort(gone, false, {}, 'orchestrator', 'high'), {});
});

test('the card of an entry that offers levels carries the select; a stale saved level warns', () => {
  const state = effortState();
  const [orchestrator, implementer] = vm.cardsOf(state, false, {});
  assert.deepEqual(orchestrator.effort.options, [
    { value: 'low', label: 'Niedrig' }, { value: 'medium', label: 'Mittel' }, { value: 'high', label: 'Hoch' }, { value: 'xhigh', label: 'Sehr hoch' },
  ]);
  assert.equal(orchestrator.effort.value, 'medium', 'the default level is shown');
  assert.equal(orchestrator.effort.changed, false);
  assert.equal(orchestrator.effort.stale, false);
  assert.equal(orchestrator.effort.saved, undefined);
  assert.equal(orchestrator.effort.warning, undefined);
  assert.equal(implementer.effort, undefined, 'a card without offered levels carries no effort');
  const edits = vm.effort(state, false, {}, 'orchestrator', 'high');
  const changed = vm.cardsOf(state, false, edits)[0];
  assert.equal(changed.effort.value, 'high');
  assert.equal(changed.effort.changed, true);
  assert.equal(changed.tag, 'geändert', 'a thinking-only edit is visible on the role');
  // An unknown level shows its raw value.
  const picks = vm.pick(state, false, {}, 'implementer', 'cloud:lab-coder');
  const [, labCard] = vm.cardsOf(state, false, picks);
  assert.deepEqual(labCard.effort.options.map(option => [option.value, option.label]), [['off', 'Aus'], ['max', 'Maximum'], ['turbo', 'turbo']]);
  assert.equal(labCard.effort.value, 'off', 'without a default the first offered level shows');
  // the stale level shows as the chosen one, with a warning naming it
  const stale = effortState({ stale: true });
  const [card] = vm.cardsOf(stale, false, {});
  assert.equal(card.effort.value, 'xhigh');
  assert.equal(card.effort.stale, true);
  assert.equal(card.effort.saved, 'xhigh');
  assert.equal(card.effort.changed, false);
  assert.match(card.effort.warning, /Sehr hoch/);
  // a changed pick leaves the stale state: the new entry's default shows
  const moved = vm.pick(stale, false, {}, 'orchestrator', 'cloud:lab-coder');
  const [movedCard] = vm.cardsOf(stale, false, moved);
  assert.equal(movedCard.effort.stale, false);
  assert.equal(movedCard.effort.value, 'off');
});

test('before the first read the cards say so; after a failed read they say that, and the list holds the notice', () => {
  const loading = vm.cardsOf(null, false, {});
  assert.deepEqual(loading.map(card => [card.status, card.title]), [['loading', 'Wird geladen …'], ['loading', 'Wird geladen …']]);
  assert.equal(loading[0].active, true, 'the card the dialog focuses exists while loading');
  const failed = vm.cardsOf(null, false, {}, true);
  assert.deepEqual(failed.map(card => [card.status, card.title]), [['unavailable', 'Nicht geladen'], ['unavailable', 'Nicht geladen']]);
  assert.equal(vm.candidatesOf(null, false, {}, {}).loading, true);
  assert.deepEqual(vm.loadNoticeOf({ status: 'error', value: null, error: 'load' }), { source: 'load', status: 'error', message: 'Rollen und Modelle konnten nicht geladen werden. Bitte erneut laden.' });
  assert.equal(vm.loadNoticeOf({ status: 'loading', value: null, error: null }), undefined);
  assert.equal(vm.loadNoticeOf({ status: 'ready', value: fixture('roles'), error: 'load' }), undefined, 'with a state the footer says it');
  assert.deepEqual(vm.footerOf(null, false, {}, { error: 'load' }, {}), { kind: 'info', text: '' });
  assert.equal(vm.footerOf(fixture('roles'), false, {}, { error: 'load' }, {}).kind, 'error');
  assert.equal(vm.canApply(null, false, {}), false);
});
