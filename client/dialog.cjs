'use strict';

// The dialog: dsh's own Modal, the pair on the left, the candidates of the active slot on the
// right. Choosing edits a draft; "Übernehmen" saves it. `createDialog` receives React and dsh's
// primitives from dsh-client.cjs, the only module that requires them.
const { dialog: D, EFFORT_LABELS } = require('./strings.cjs');
const vm = require('./view-model.cjs');

const NARROW = '(max-width: 719px)';

const isTextField = element => element instanceof HTMLElement && (element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName));

function createDialog({ React, ui, icons }) {
  const h = React.createElement;
  const { useState, useEffect, useLayoutEffect, useRef, useId, useSyncExternalStore, useCallback } = React;
  const { Modal, Button, Input, Tag, StateDot, SegmentedTabs } = ui;
  const NoIcon = ({ className }) => h('span', { className });
  const Icon = ({ name, size = 16, className }) => h(icons[name] ?? NoIcon, { size, className: ['ibr-icon', className].filter(Boolean).join(' ') });

  const useNarrow = () => {
    const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
    useEffect(() => {
      const query = window.matchMedia(NARROW);
      const change = () => setNarrow(query.matches);
      query.addEventListener('change', change); change();
      return () => query.removeEventListener('change', change);
    }, []);
    return narrow;
  };

  function Assignment({ card, titleId, detailId }) {
    return h(React.Fragment, null,
      h('span', { id: titleId, className: 'ibr-card-title', title: card.title },
        (card.status === 'gone' || card.status === 'blocked') && h(Icon, { name: 'warning', className: 'ibr-warn' }),
        card.title),
      h('span', { id: detailId, className: 'ibr-card-detail' },
        card.facts && h('span', { className: 'ibr-card-facts', title: card.facts }, card.facts),
        card.route && h('span', { className: 'ibr-card-route', title: D.roleRoute(card.route) }, D.roleRoute(card.route)),
        card.warning && h('span', { className: 'ibr-card-warning' }, card.warning),
        card.hint && h('span', { className: 'ibr-card-hint' }, card.hint)));
  }

  // ---- the pair -----------------------------------------------------------------------

  function SlotCard({ card, onActivate, cardRef }) {
    const labelId = useId(), titleId = useId(), detailId = useId();
    return h('div', {
      ref: cardRef, role: 'radio', 'aria-checked': card.active, 'aria-disabled': card.locked || undefined,
      'aria-labelledby': `${labelId} ${titleId}`, 'aria-describedby': detailId,
      tabIndex: card.active ? 0 : -1, 'data-slot': card.id, 'data-status': card.status, 'data-testid': `ibr-slot-${card.id}`,
      ...(card.active ? { 'data-modal-autofocus': '' } : {}), className: 'ibr-card',
      onClick: () => onActivate(card.id),
    },
    h('span', { className: 'ibr-card-head' },
      h('span', { id: labelId, className: 'ibr-card-label' }, card.label),
      card.tag && h(Tag, { tone: 'neutral' }, card.tag)),
    h(Assignment, { card, titleId, detailId }));
  }

  // The select belongs to the same visual card, alongside the role radio.
  function EffortSelect({ card, frozen, onEffort }) {
    const selectId = useId(), warningId = useId();
    const effort = card.effort;
    if (!effort) return null;
    const staleOption = effort.stale && effort.saved !== undefined && !effort.options.some(option => option.value === effort.saved);
    return h('div', { className: 'ibr-effort', 'data-slot': card.id },
      h('label', { className: 'ibr-effort-label', htmlFor: selectId }, D.effortLabel),
      h('select', {
        id: selectId, className: 'ibr-effort-select', 'data-testid': `ibr-effort-${card.id}`,
        'aria-label': D.effortFor(card.label), 'aria-describedby': effort.warning ? warningId : undefined,
        value: effort.value, disabled: frozen || card.locked,
        onChange: event => onEffort(card.id, event.currentTarget.value),
      },
      effort.options.map(option => h('option', { key: option.value, value: option.value }, option.label)),
      staleOption && h('option', { key: `stale-${effort.saved}`, value: effort.saved, disabled: true }, EFFORT_LABELS[effort.saved] ?? effort.saved)),
      effort.warning && h('p', { id: warningId, className: 'ibr-effort-warning' }, h(Icon, { name: 'warning', size: 14, className: 'ibr-warn' }), effort.warning));
  }

  function PairHelp({ cards }) {
    return h('details', { className: 'ibr-pair-help' },
      h('summary', null, D.roleHelp),
      cards.map(card => h('p', { key: card.id }, h('strong', null, card.label), ' ', card.explain)),
      cards.some(card => card.effort) && h('p', null, D.effortHint));
  }

  function Pair({ cards, onActivate, cardRefs, frozen, onEffort }) {
    const keys = event => {
      if (!event.target.closest?.('[role="radio"]')) return;
      const move = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (move === undefined) return;
      const free = cards.filter(card => !card.locked);
      const at = free.findIndex(card => card.active);
      const next = free[(at + move + free.length) % free.length];
      event.preventDefault();
      if (next && next.id !== free[at]?.id) { onActivate(next.id); cardRefs.current[next.id]?.focus(); }
    };
    return h('div', { className: 'ibr-pair' },
      h('div', { className: 'ibr-slot-list', role: 'radiogroup', 'aria-label': D.pairLabel, onKeyDown: keys },
        cards.map(card => h('div', {
          key: card.id, className: 'ibr-slot-card', 'data-active': card.active || undefined,
          'data-status': card.status, 'data-slot': card.id,
        },
        h(SlotCard, { card, onActivate, cardRef: element => { cardRefs.current[card.id] = element; } }),
        h(EffortSelect, { card, frozen, onEffort })))),
      h(PairHelp, { cards }));
  }

  // Two compact role tabs above the current assignment on narrow screens.
  function PairTabs({ cards, onActivate, frozen, onEffort }) {
    const active = cards.find(card => card.active);
    const items = cards.map(card => ({
      value: card.id, id: `ibr-tab-${card.id}`, panelId: 'ibr-tab-panel',
      label: h('span', { className: 'ibr-tab-label' }, card.label),
    }));
    useLayoutEffect(() => {
      for (const card of cards) document.getElementById(`ibr-tab-${card.id}`)?.setAttribute('data-testid', `ibr-slot-${card.id}`);
    });
    useLayoutEffect(() => {
      const tab = document.getElementById(`ibr-tab-${active.id}`);
      if (tab && !tab.closest('[role="dialog"]')?.contains(document.activeElement)) tab.focus();
    }, []);
    return h('div', { className: 'ibr-pair ibr-pair-tabs' },
      h(SegmentedTabs, { items, value: active.id, onChange: onActivate, label: D.pairLabel, className: 'ibr-tabs' }),
      h('div', { id: 'ibr-tab-panel', role: 'tabpanel', 'aria-labelledby': `ibr-tab-${active.id}`,
        className: 'ibr-current ibr-slot-card', 'data-status': active.status, 'data-slot': active.id },
        h('div', { className: 'ibr-current-main' },
          active.tag && h(Tag, { tone: 'neutral', className: 'ibr-tag-end' }, active.tag),
          h(Assignment, { card: active })),
        h(EffortSelect, { card: active, frozen, onEffort })),
      h(PairHelp, { cards }));
  }

  // ---- the candidates -----------------------------------------------------------------

  function StateTag({ state }) {
    if (!state) return null;
    return h(Tag, { tone: state.tone === 'loaded' ? 'success' : state.tone === 'loading' ? 'info' : 'outline' },
      state.tone === 'loading' && h(StateDot, { state: 'ongoing', size: 10, className: 'ibr-dot' }), state.text);
  }

  function Row({ row, tabbable, frozen, onChoose, onFocus }) {
    const dim = !row.selectable;
    return h('div', {
      role: 'option', 'aria-selected': row.current, 'aria-disabled': dim || frozen || undefined, 'aria-label': row.ariaLabel,
      tabIndex: tabbable ? 0 : -1, className: 'ibr-row', 'data-testid': 'ibr-entry', 'data-entry-id': row.id, 'data-kind': row.kind,
      'data-dim': dim || undefined, onClick: () => onChoose(row.id), onFocus: () => onFocus(row.id),
    },
    h('span', { className: 'ibr-radio', 'aria-hidden': 'true' }),
    h('span', { className: 'ibr-row-main' },
      h('span', { className: 'ibr-row-title', title: row.label }, h('span', { className: 'ibr-row-name' }, row.label)),
      row.facts && h('span', { className: 'ibr-row-facts' }, row.facts),
      row.route && h('span', { className: 'ibr-row-route', title: D.roleRoute(row.route) }, D.roleRoute(row.route)),
      row.key && row.key !== row.label && h('span', { className: 'ibr-row-key', title: row.key }, row.key),
      row.reason && h('span', { className: 'ibr-row-reason' }, h(Icon, { name: 'warning', size: 14, className: 'ibr-warn' }), row.reason)),
    h('span', { className: 'ibr-row-tags' }, h(StateTag, { state: row.state }), row.tags.map(tag => h(Tag, { key: tag, tone: 'neutral' }, tag))));
  }

  function Notice({ notice, onRetry }) {
    return h('div', { className: 'ibr-notice', role: notice.status === 'error' ? 'alert' : 'status', 'data-testid': `ibr-notice-${notice.source}`, 'data-status': notice.status },
      h(Icon, { name: 'warning', size: 18, className: 'ibr-warn' }),
      h('div', { className: 'ibr-notice-text' }, h('p', { className: 'ibr-notice-message' }, notice.message), notice.hint && h('p', { className: 'ibr-notice-hint' }, notice.hint)),
      h(Button, { variant: 'outline', size: 'sm', className: 'ibr-retry', 'data-testid': `ibr-retry-${notice.source}`, onClick: onRetry }, D.retry));
  }

  function Group({ group, rove, frozen, onChoose, onFocus, onRetry }) {
    const headingId = useId();
    if (group.replaced) return h('section', { className: 'ibr-group', 'data-testid': `ibr-group-${group.id}`, 'data-replaced': '' }, h(Notice, { notice: group.notice, onRetry }));
    return h('section', { className: 'ibr-group', role: 'group', 'aria-labelledby': headingId, 'data-testid': `ibr-group-${group.id}` },
      h('header', { className: 'ibr-group-head' },
        h('h4', { id: headingId, className: 'ibr-group-title' }, group.title),
        group.note && h('span', { className: 'ibr-group-note', title: group.note.text },
          h(StateDot, { state: group.note.loaded ? 'done' : 'idle', size: 8 }), group.note.text)),
      group.notice && h(Notice, { notice: group.notice, onRetry }),
      group.empty && h('p', { className: 'ibr-empty' }, group.empty),
      group.rows.length > 0 && h('div', { role: 'listbox', 'aria-labelledby': headingId, className: 'ibr-rows' },
        group.rows.map(row => h(Row, { key: row.id, row, tabbable: rove === row.id, frozen, onChoose, onFocus }))));
  }

  function NoneRow({ none, tabbable, frozen, onChoose, onFocus }) {
    return h('div', { role: 'listbox', 'aria-label': D.candidatesLabel, className: 'ibr-rows ibr-rows-none' },
      h('div', {
        role: 'option', 'aria-selected': none.current, 'aria-disabled': frozen || undefined, tabIndex: tabbable ? 0 : -1, className: 'ibr-row',
        'data-testid': 'ibr-none', 'data-none': '', onClick: () => onChoose(null), onFocus: () => onFocus(''),
      }, h('span', { className: 'ibr-radio', 'aria-hidden': 'true' }),
      h('span', { className: 'ibr-row-main' }, h('span', { className: 'ibr-row-title' }, none.label), h('span', { className: 'ibr-row-facts' }, none.hint)),
      h('span', { className: 'ibr-row-tags' })));
  }

  function Skeleton() {
    return h('div', { className: 'ibr-skeleton', 'aria-hidden': 'true', 'data-testid': 'ibr-skeleton' },
      [0, 1, 2].map(group => h('div', { key: group, className: 'ibr-skeleton-group' }, [0, 1, 2].map(row => h('span', { key: row, className: 'ibr-skeleton-row' })))));
  }

  function PickerTools({ cand, searchRef, onQuery, onFilter }) {
    const clear = () => { onQuery(''); searchRef.current?.focus(); };
    return h('div', { className: 'ibr-picker-tools' },
      h('div', { className: 'ibr-search-wrap' },
        h(Input, {
          ref: searchRef, className: 'ibr-search', icon: h(Icon, { name: 'search' }), value: cand.query, placeholder: D.search,
          'aria-label': D.searchLabel, 'data-testid': 'ibr-search', autoComplete: 'off', spellCheck: false,
          onChange: event => onQuery(event.currentTarget.value),
        }),
        cand.query
          ? h('button', { type: 'button', className: 'ibr-search-clear', 'aria-label': D.clearSearch, title: D.clearSearch, onClick: clear }, '×')
          : h('kbd', { className: 'ibr-search-shortcut', 'aria-hidden': 'true' }, '/')),
      h('div', { className: 'ibr-filters', role: 'group', 'aria-label': D.filterLabel },
        cand.filters.map(filter => h('button', {
          type: 'button', key: filter.id, className: 'ibr-filter', 'aria-pressed': cand.filter === filter.id,
          'data-testid': `ibr-filter-${filter.id}`, onClick: () => onFilter(filter.id),
        }, filter.label, h('span', { className: 'ibr-filter-count' }, filter.count)))));
  }

  // ---- the dialog ----------------------------------------------------------------------

  function useSnapshot(seat) {
    return useSyncExternalStore(seat.subscribe, seat.getSnapshot, seat.getSnapshot);
  }

  function Footer({ footer, canApply, saving, onCancel, onApply, onReload }) {
    return h('div', { className: 'ibr-footer' },
      h('div', { className: 'ibr-status-line' },
        h('span', { className: 'ibr-status', 'data-testid': 'ibr-status', 'data-kind': footer.kind, role: footer.kind === 'error' ? 'alert' : 'status' }, footer.text),
        footer.reload && h(Button, { variant: 'ghost', size: 'sm', className: 'ibr-footer-reload', onClick: onReload }, D.reload)),
      h('div', { className: 'ibr-footer-buttons' },
        h(Button, { variant: 'outline', 'data-testid': 'ibr-cancel', onClick: onCancel }, D.cancel),
        h(Button, { variant: 'primary', disabled: !canApply, 'data-testid': 'ibr-apply', 'aria-busy': saving || undefined, onClick: onApply },
          saving && h(StateDot, { state: 'ongoing', size: 14 }), D.apply)));
  }

  function RolesDialog({ seat, hero, running, onClose }) {
    const snapshot = useSnapshot(seat);
    const value = snapshot.value;
    const narrow = useNarrow();
    const [edits, setEdits] = useState({});
    const [filter, setFilter] = useState('all');
    const [query, setQuery] = useState('');
    const [rove, setRove] = useState(null);
    const rootRef = useRef(null), scrollRef = useRef(null), searchRef = useRef(null), cardRefs = useRef({});
    const headingId = useId();
    useEffect(() => { void seat.load({ force: true }); }, [seat]);

    const busy = running || Boolean(value?.busy);
    const frozen = busy || snapshot.saving;
    const draft = vm.draftOf(value, hero, edits);
    const cards = vm.cardsOf(value, hero, edits, snapshot.status === 'error');
    const cand = vm.candidatesOf(value, hero, edits, { filter, query });
    const apply = vm.canApply(value, hero, edits, { busy, saving: snapshot.saving });
    const footer = vm.footerOf(value, hero, edits, snapshot, { busy });
    const loadNotice = vm.loadNoticeOf(snapshot);

    const activate = useCallback(slot => setEdits(previous => vm.activate(value, hero, previous, slot)), [value, hero]);
    const choose = id => {
      if (frozen) return;
      setEdits(previous => vm.pick(value, hero, previous, draft.active, id));
    };
    // The level select edits the draft and leaves the active slot as it is.
    const changeEffort = (slotId, level) => {
      if (frozen) return;
      setEdits(previous => vm.effort(value, hero, previous, slotId, level));
    };
    const resetResults = () => {
      setRove(null);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    };
    const updateQuery = next => { setQuery(next); resetResults(); };
    const updateFilter = next => { setFilter(next); resetResults(); };
    const doApply = async () => {
      if (!apply) return;
      if (await seat.apply(vm.pairOf(draft))) onClose();
    };

    // "/" focuses search; Ctrl+Enter applies; Esc clears a query before it closes the picker.
    const capture = event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void doApply(); return; }
      if (event.key === 'Escape' && query && (event.target === searchRef.current || !isTextField(event.target))) {
        event.preventDefault(); updateQuery(''); return;
      }
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !isTextField(event.target)) {
        event.preventDefault(); searchRef.current?.focus();
      }
    };

    // A list that rebuilds for another slot keeps focus on the same entry when it is still there.
    const optionIds = [...(cand.none ? [''] : []), ...cand.groups.flatMap(group => group.rows.map(row => row.id))];
    const choice = draft.picks[draft.active];
    const currentId = choice === null ? '' : choice;
    const target = optionIds.includes(rove) ? rove : optionIds.includes(currentId) ? currentId : optionIds[0];
    useEffect(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      if (!rootRef.current?.closest('[role="dialog"]')?.contains(document.activeElement)) {
        (cardRefs.current[draft.active] ?? rootRef.current?.querySelector('[role="tab"][aria-selected="true"]'))?.focus();
      }
    }, [draft.active]);

    const listKeys = event => {
      const row = event.target.closest?.('[role="option"]');
      if (!row) return;
      const rows = [...scrollRef.current.querySelectorAll('[role="option"]')];
      const at = rows.indexOf(row);
      const to = { ArrowDown: rows[Math.min(at + 1, rows.length - 1)], ArrowUp: rows[Math.max(at - 1, 0)], Home: rows[0], End: rows[rows.length - 1] }[event.key];
      if (to) { event.preventDefault(); to.focus(); to.scrollIntoView?.({ block: 'nearest' }); return; }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(row.hasAttribute('data-none') ? null : row.dataset.entryId); }
    };

    const reload = () => { void seat.load({ force: true }); };
    const shared = { rove: target, frozen, onChoose: choose, onFocus: setRove, onRetry: reload };
    const body = h('div', { ref: rootRef, className: 'ibr-body', 'data-testid': 'ibr-dialog', 'data-narrow': narrow || undefined, 'data-hero': hero || undefined, 'aria-busy': (!value && snapshot.status !== 'error') || undefined },
      narrow ? h(PairTabs, { cards, onActivate: activate, frozen, onEffort: changeEffort }) : h(Pair, { cards, onActivate: activate, cardRefs, frozen, onEffort: changeEffort }),
      h('section', { className: 'ibr-cand', 'data-slot': draft.active, 'aria-labelledby': headingId },
        h('header', { className: 'ibr-cand-head' },
          h('h3', { id: headingId, className: 'ibr-cand-title' }, cand.heading),
          h(Button, { variant: 'ghost', size: 'sm', className: 'ibr-reload', 'data-testid': 'ibr-reload', 'aria-label': D.reloadLabel, title: D.reloadLabel, onClick: reload },
            h(Icon, { name: 'refresh' }))),
        h(PickerTools, { cand, searchRef, onQuery: updateQuery, onFilter: updateFilter }),
        h('div', { ref: scrollRef, className: 'ibr-scroll', onKeyDown: listKeys },
          cand.loading ? (loadNotice ? h(Notice, { notice: loadNotice, onRetry: reload }) : h(Skeleton))
            : h(React.Fragment, null,
              cand.none && h(NoneRow, { none: cand.none, tabbable: target === '', frozen, onChoose: choose, onFocus: setRove }),
              cand.groups.map(group => h(Group, { key: group.id, group, ...shared })),
              cand.noMatch && h('p', { className: 'ibr-empty', role: 'status' }, cand.noMatch)))));
    return h(Modal, {
      open: true, onClose, title: D.title, closeLabel: D.close, className: 'ibr-dialog', contentClassName: 'ibr-content',
      onKeyDownCapture: capture,
      description: h(React.Fragment, null, vm.descriptionOf(hero, narrow), busy && h('span', { className: 'ibr-busy-note', 'data-testid': 'ibr-busy-note' }, D.busy)),
      footer: h(Footer, { footer, canApply: apply, saving: snapshot.saving, onCancel: onClose, onApply: doApply, onReload: reload }),
    }, body);
  }

  return { RolesDialog };
}

module.exports = { createDialog };
