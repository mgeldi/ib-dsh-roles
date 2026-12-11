'use strict';

// All copy a person reads, in German, and the table of slots. Nothing else in client/ contains
// a sentence. Words: "Inference Brain" and "Rollen", never "Hermes Brain".

// A slot is one place of the pair. A third slot is one more entry here plus its own saved state
// (REQUIREMENTS R9.3). `required` slots must be chosen; `needs` names the slot to choose first.
const SLOTS = Object.freeze([
  Object.freeze({
    id: 'orchestrator', label: 'Orchestrator', required: true,
    candidates: 'Modell für Orchestrator',
    explain: 'Plant, delegiert und prüft das Ergebnis.',
    empty: 'Noch nicht gewählt',
  }),
  Object.freeze({
    id: 'implementer', label: 'Implementer', required: false, needs: 'orchestrator',
    candidates: 'Modell für Implementer',
    explain: 'Bearbeitet delegierte Aufgaben nacheinander. Zwei verschiedene lokale Modelle können einen Modellwechsel erfordern.',
    explainNone: 'Der Orchestrator setzt selbst um. Delegation ist deaktiviert.',
    empty: 'Noch nicht gewählt',
    emptyHint: 'Optional. Ohne Auswahl übernimmt der Orchestrator.',
    waiting: 'Erst den Orchestrator wählen',
    none: 'Kein separates Modell',
    noneHint: 'Der Orchestrator arbeitet allein.',
  }),
]);

// What a group says about itself. A group id that is not here uses the title and hint of the wire.
const GROUPS = Object.freeze({
  'ib-roles': Object.freeze({
    title: 'Rollen aus Inference Brain',
    empty: 'Noch keine Rollen in Inference Brain angelegt.',
  }),
  endpoints: Object.freeze({
    title: 'Weitere Endpunkte',
    empty: 'Keine weiteren Endpunkte deklariert.',
    noneAllowed: slot => `Für den ${slot} ist kein Endpunkt freigegeben.`,
  }),
  'ib-models': Object.freeze({
    title: 'Lokale Modelle',
    empty: 'Inference Brain meldet keine startbaren Modelle.',
  }),
});

const REASONS = Object.freeze({
  'target-missing': () => 'Zielmodell fehlt in Inference Brain',
  'mode-unsupported': entry => entry.mode ? `Modus ${entry.mode} wird in dieser Einrichtung nicht angewendet` : 'Der Modus wird in dieser Einrichtung nicht angewendet',
  'missing-key': entry => entry.keyRef ? `Schlüssel fehlt: ${entry.keyRef}` : 'Schlüssel fehlt',
  unavailable: () => 'Nicht verfügbar',
});

// The menu translates known levels and keeps unrecognized backend names visible.
const EFFORT_LABELS = Object.freeze({
  auto: 'Modellstandard', off: 'Aus', minimal: 'Minimal', low: 'Niedrig',
  medium: 'Mittel', high: 'Hoch', xhigh: 'Sehr hoch', max: 'Maximum',
});

const TIERS = Object.freeze({ 'very-fast': 'sehr schnell', fast: 'schnell', medium: 'mittel', slow: 'langsam' });
const ENGINES = Object.freeze({ strata: 'Strata', ninfer: 'NInfer', 'llama-cpp': 'llama.cpp', 'llama.cpp': 'llama.cpp', basalt: 'Basalt', polystrata: 'PolyStrata', api: 'API' });
const STATES = Object.freeze({ loaded: 'geladen', loading: 'lädt', sleeping: 'schläft' });

// What a failed read or save says, by kind (state.cjs decides the kind from the error code).
const ERRORS = Object.freeze({
  'unsupported-preset': 'Diese Vorlage unterstützt die Rollenauswahl nicht. Wechsle zur Vorlage „Standard“.',
  conflict: 'Die Auswahl wurde inzwischen geändert. Bitte neu laden.',
  busy: 'Die Unterhaltung arbeitet noch. Auswahl nach Abschluss erneut versuchen.',
  unavailable: 'Diese Auswahl ist gerade nicht möglich. Bitte eine andere wählen.',
  save: 'Die Auswahl konnte nicht gespeichert werden. Bitte erneut versuchen.',
  load: 'Rollen und Modelle konnten nicht geladen werden. Bitte erneut laden.',
});

module.exports = Object.freeze({
  SLOTS, GROUPS, REASONS, EFFORT_LABELS, TIERS, ENGINES, STATES, ERRORS,
  dialog: Object.freeze({
    title: 'Rollen',
    close: 'Schließen',
    descriptionSession: 'Wähle die Modelle und Denktiefe für diese Unterhaltung.',
    descriptionDefault: 'Wähle die Modelle und Denktiefe für neue Unterhaltungen.',
    descriptionNarrowSession: 'Modelle und Denktiefe für diese Unterhaltung.',
    descriptionNarrowDefault: 'Modelle und Denktiefe für neue Unterhaltungen.',
    busy: 'Die Unterhaltung läuft. Änderungen sind danach möglich.',
    pairLabel: 'Orchestrator und Implementer',
    bothRoles: 'Beide Rollen',
    delegates: 'delegiert an',
    changed: 'geändert',
    proposed: 'Vorschlag',
    loading: 'Wird geladen …',
    notLoaded: 'Nicht geladen',
    unverified: 'gespeichert, gerade nicht prüfbar',
    gone: 'nicht mehr vorhanden',
    goneHint: 'Bitte neu wählen.',
    blocked: 'gerade nicht nutzbar',
    wrongSlot: 'Für diesen Platz nicht freigegeben',
    reload: 'Neu laden',
    reloadLabel: 'Rollen und Modelle neu laden',
    retry: 'Erneut versuchen',
    candidatesLabel: 'Kandidaten',
    filterLabel: 'Modellquellen filtern',
    filters: Object.freeze({ all: 'Alle', roles: 'IB-Rollen', models: 'Lokal', endpoints: 'Endpunkte' }),
    clearSearch: 'Suche leeren',
    roleHelp: 'Was machen die Rollen?',
    roleRoute: name => `Rolle ${name}`,
    noResult: 'Für diese Rolle stehen gerade keine Modelle zur Auswahl.',
    narrowExplain: 'Was macht das?',
    effortLabel: 'Denktiefe',
    effortFor: label => `Denktiefe für ${label}`,
    effortHint: 'Mehr Denktiefe kann mehr Zeit und Tokens kosten.',
    effortStale: (level, label = level) => `Die gespeicherte Stufe „${label}“ bietet dieser Eintrag nicht mehr an. Bitte eine neue Stufe wählen.`,
    cancel: 'Abbrechen',
    apply: 'Übernehmen',
    saving: 'Auswahl wird gespeichert …',
    footerSession: 'Gilt für diese und neue Unterhaltungen.',
    footerDefault: 'Gilt für neue Unterhaltungen.',
    footerDirtySession: 'Ungespeichert · Gilt für diese und neue Unterhaltungen.',
    footerDirtyDefault: 'Ungespeichert · Gilt für neue Unterhaltungen.',
    footerProposalSession: 'Vorschlag aus IB-Rollen · Gilt für diese und neue Unterhaltungen.',
    footerProposalDefault: 'Vorschlag aus IB-Rollen · Gilt für neue Unterhaltungen.',
    footerBusy: 'Die Unterhaltung arbeitet. „Übernehmen“ ist gesperrt.',
    search: 'Modell suchen',
    searchLabel: 'Modelle durchsuchen',
    noMatch: query => `Kein Modell passt zu „${query}“.`,
    ibDown: 'Inference Brain antwortet nicht.',
    ibDownHint: 'Rollen und Modelle aus Inference Brain lassen sich gerade nicht laden.',
    sourceError: 'Diese Quelle meldet einen Fehler.',
    mode: mode => `Modus ${mode}`,
    noteLoaded: 'Geladen',
  }),
  button: Object.freeze({
    title: 'Rollen',
    loading: 'Rollen …',
    unchosen: 'Rollen wählen',
    single: 'Einzelagent',
    open: 'Dialog öffnen',
    failed: 'Rollen konnten nicht geladen werden.',
    incompatible: 'Rollen: nicht kompatibel',
    incompatibleHint: missing => `Diese dsh-Version bietet nicht, was die Rollenauswahl braucht: ${missing.join(', ')}.`,
    noneAria: 'kein separates Modell',
    goneTip: name => `${name} ist nicht mehr vorhanden`,
    blockedTip: name => `${name} ist gerade nicht nutzbar`,
  }),
});
