'use strict';

// The button on the composer and the component the slot renders. It opens the dialog; it reads
// the seat's snapshot and nothing else. `createButton` receives React, dsh's primitives and the
// dialog from dsh-client.cjs.
const { button: B } = require('./strings.cjs');
const vm = require('./view-model.cjs');
const { showHermesRoles } = require('./state.cjs');

function createButton({ React, ui, icons, Dialog, missing = [] }) {
  const h = React.createElement;
  const { useState, useEffect, useSyncExternalStore } = React;
  const NoIcon = ({ className }) => h('span', { className });
  const Icon = ({ name, className }) => h(icons[name] ?? NoIcon, { size: 16, className: ['ibr-icon', className].filter(Boolean).join(' ') });

  // A dsh update took away something the dialog needs: say so, name it, and do nothing else.
  function IncompatibleButton() {
    const tip = B.incompatibleHint(missing);
    return h('button', { type: 'button', disabled: true, className: 'ibr-button', title: tip, 'aria-label': `${B.incompatible}. ${tip}`, 'data-testid': 'ibr-button', 'data-kind': 'incompatible' },
      h('span', { className: 'ibr-button-text' }, B.incompatible));
  }

  function RolesButton({ seat, hero, locked }) {
    const snapshot = useSyncExternalStore(seat.subscribe, seat.getSnapshot, seat.getSnapshot);
    const [open, setOpen] = useState(false);
    useEffect(() => { void seat.load(); }, [seat]);
    useEffect(() => { setOpen(false); }, [seat]);
    const model = vm.buttonModel(snapshot, hero);
    return h(React.Fragment, null,
      h(ui.Pill, {
        className: 'ibr-button', onClick: () => setOpen(true), title: model.tooltip, 'aria-label': model.ariaLabel, 'aria-haspopup': 'dialog', 'aria-expanded': open,
        'data-testid': 'ibr-button', 'data-kind': model.kind, 'data-warning': model.warning || undefined,
      }, h(Icon, { name: model.warning ? 'warning' : 'settings', className: model.warning ? 'ibr-warn' : undefined }),
      h('span', { className: 'ibr-button-text' }, model.text), h(Icon, { name: 'chevronDown', className: 'ibr-button-chevron' })),
      open && h(Dialog, { seat, hero, running: locked, onClose: () => setOpen(false) }));
  }

  // The slot component: the button shows while dsh's model seat holds Inference Brain's generic
  // entry or one of the plugin's own routes, and never in a child conversation.
  function NativeSeat(props) {
    const nativeModel = props.useHermesNativeModel(state => state);
    const running = props.useSession(session => session.running);
    if (!props.available || !showHermesRoles(nativeModel)) return null;
    if (missing.length > 0) return h(IncompatibleButton);
    return h(RolesButton, { key: props.sessionId, seat: props.roleSeat, hero: props.roleSeat.sessionId === undefined, locked: running });
  }

  return { RolesButton, NativeSeat, IncompatibleButton };
}

module.exports = { createButton };
