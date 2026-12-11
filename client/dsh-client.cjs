'use strict';

// The only module that uses dsh's client services: the platform modules (react, the primitives,
// zod) and `ctx` (remote, slots, model directories, sessions). When a dsh update takes one away,
// it fails here, by name, and nowhere else. Everything it needs from the other modules arrives
// through factories, so they can be tested without dsh.
const React = require('react');
const ui = require('@deepseek-ai/dsh-client-ui-primitives');
const { makeRoleRemoteSpec } = require('../remote-spec.js');
const { createRoleClient } = require('./state.cjs');
const { createDialog } = require('./dialog.cjs');
const { createButton } = require('./button.cjs');
const { css } = require('./styles.cjs');

// What the dialog draws with. An icon is a nicety and may be absent; the others are not.
const PRIMITIVES = ['Modal', 'Button', 'Input', 'Tag', 'StateDot', 'Pill', 'SegmentedTabs'];
const ICONS = {
  settings: 'IconSettingsOutlineRegular', chevronDown: 'IconChevronDownOutlineRegular', chevronRight: 'IconChevronRightOutlineRegular',
  warning: 'IconWarningOutlineRegular', refresh: 'IconRefreshOutlineRegular', search: 'IconSearchOutlineRegular',
};

// Native ModelDirectoryResolver methods carry the caller's Cordis context, including when they
// lazily create the first directory for a session.
const inject = ['remote', 'remote.session', 'slots', 'modelDirectories', 'sessions'];

// What the plugin needs from ctx to put anything on the screen.
function serviceGaps(ctx) {
  const gaps = [];
  if (typeof ctx.slots?.inject !== 'function') gaps.push('ctx.slots.inject');
  if (typeof ctx.slots?.register !== 'function') gaps.push('ctx.slots.register');
  if (typeof ctx.modelDirectories?.directoryFor !== 'function') gaps.push('ctx.modelDirectories.directoryFor');
  if (typeof ctx.sessions?.subagentAddress !== 'function') gaps.push('ctx.sessions.subagentAddress');
  return gaps;
}

const primitiveGaps = () => PRIMITIVES.filter(name => ui[name] == null);

async function apply(ctx) {
  try {
    return await mountRoleClient(ctx);
  } catch (error) {
    console.error('[hermes-roles client] apply failed', error?.stack ?? String(error));
    throw error;
  }
}

async function mountRoleClient(ctx) {
  const gaps = serviceGaps(ctx);
  if (gaps.length > 0) throw new Error(`hermes-roles client: this dsh does not offer ${gaps.join(', ')}`);
  const zod = require('zod');
  const unmountRemote = await ctx.remote.$mount(makeRoleRemoteSpec(zod.z ?? zod));
  // Mount creates a traced namespace service. Native Cordis requires an
  // explicit post-mount injection before reading remote.hermesRoles.
  const mounted = ctx.inject(['remote.hermesRoles', ...inject.slice(1)], registerRoleUi);
  try {
    await mounted;
  } catch (error) {
    await mounted.dispose();
    await unmountRemote();
    throw error;
  }
  return async () => {
    await mounted.dispose();
    await unmountRemote();
  };
}

async function registerRoleUi(ctx) {
  const missing = primitiveGaps();
  if (missing.length > 0) console.error(`[hermes-roles client] dsh primitives missing: ${missing.join(', ')}`);
  const icons = Object.fromEntries(Object.entries(ICONS).map(([name, exportName]) => [name, ui[exportName]]).filter(([, component]) => component));
  const Dialog = missing.length > 0 ? undefined : createDialog({ React, ui, icons }).RolesDialog;
  const { NativeSeat } = createButton({ React, ui, icons, Dialog, missing });
  const client = createRoleClient(ctx.remote.hermesRoles);
  const disposers = [];
  let style;
  try {
    if (typeof document !== 'undefined') {
      style = document.createElement('style'); style.dataset.hermesRoleSelector = ''; style.textContent = css; document.head.append(style);
    }
    // The conversation parent can declare this slot after our plugin starts.
    // Public declaration-lifetime injection also rebuilds the entry if that
    // parent is replaced, and disposes it when the declaration disappears.
    disposers.push(ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
      name: 'conversation.input.right', id: 'hermes-roles', order: Number.MAX_SAFE_INTEGER,
      inject: sessionId => ({
        roleSeat: client.scope(sessionId),
        available: ctx.sessions.subagentAddress(sessionId) === undefined,
        hooks: { hermesNativeModel: ctx.modelDirectories.directoryFor(sessionId).store },
      }),
    }, NativeSeat)));
    disposers.push(ctx.on('connection/reset', () => { void client.refreshObserved(); }));
    if (typeof window !== 'undefined' && window.addEventListener) {
      const refresh = () => { if (typeof document === 'undefined' || document.visibilityState === 'visible') void client.refreshObserved(); };
      window.addEventListener('focus', refresh);
      disposers.push(() => window.removeEventListener('focus', refresh));
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose();
    style?.remove(); client.dispose();
    throw error;
  }
  return () => {
    client.dispose();
    for (const dispose of disposers.reverse()) dispose();
    style?.remove();
  };
}

module.exports = { inject, apply, serviceGaps, primitiveGaps, PRIMITIVES, ICONS };
