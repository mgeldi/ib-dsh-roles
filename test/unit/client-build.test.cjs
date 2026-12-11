const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '../..');
const clientDir = join(root, 'client');
const source = name => readFileSync(join(clientDir, name), 'utf8');
const files = readdirSync(clientDir).filter(name => name.endsWith('.cjs'));

// The platform module table of dsh as far as the client touches it, with a React that only records what it is asked to draw.
const element = (type, props, ...children) => ({ type, props: props ?? {}, children });
const react = { createElement: element, Fragment: 'fragment' };
const everything = new Proxy(function everything() {}, { get: () => everything, apply: () => everything });
const PRIMITIVES = ['Modal', 'Button', 'Input', 'Tag', 'StateDot', 'Pill', 'SegmentedTabs', 'IconSettingsOutlineRegular', 'IconWarningOutlineRegular'];
const platformWith = (omit = []) => id => {
  if (id === 'react') return react;
  if (id === 'react-dom') return {};
  if (id === 'zod') return { z: everything };
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return Object.fromEntries(PRIMITIVES.filter(name => !omit.includes(name)).map(name => [name, function primitive() {}]));
  throw new Error(`Not a platform module of the test: ${id}`);
};

function load(code, platform, sandbox = {}) {
  const loaded = [];
  const window = { __ModuleLoader__: { load: contribution => loaded.push(contribution) } };
  new Function('window', 'document', 'console', code)(window, sandbox.document, sandbox.console ?? console);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'ib-dsh-roles');
  return loaded[0].factory(platform);
}

function fakeCtx({ child = false, omit = [] } = {}) {
  const registered = [], mounted = [], disposed = [];
  const store = () => ({ current: { provider: 'hermesbrain', model: 'hermes-brain' }, pending: null });
  const ctx = {
    remote: { $mount: async spec => { mounted.push(spec); return async () => { disposed.push('remote'); }; }, hermesRoles: { get: async () => ({ ok: true }), set: async () => ({ ok: true }) } },
    inject: (names, register) => { const promise = Promise.resolve().then(() => register(ctx)); promise.dispose = async () => { (await promise)?.(); disposed.push('ui'); }; return promise; },
    slots: { inject: (name, build) => { build(); return () => disposed.push('slot-inject'); }, register: (options, component) => { registered.push({ options, component }); return () => disposed.push('slot'); } },
    modelDirectories: { directoryFor: () => ({ store }) },
    sessions: { subagentAddress: () => (child ? 'child' : undefined) },
    on: () => () => {},
  };
  for (const path of omit) { const [head, tail] = path.split('.'); delete ctx[head][tail]; }
  return { ctx, registered, mounted, disposed, store };
}

function fakeDocument() {
  const styles = [];
  return { styles, document: { head: { append: node => styles.push(node) }, createElement: () => ({ dataset: {}, remove() { styles.splice(0, styles.length); } }), visibilityState: 'visible' } };
}

test('client.js is what build-client.mjs makes of client/*.cjs, remote-spec.js and selection-id.js', async () => {
  const { buildClient } = await import('../../build-client.mjs');
  assert.equal(await buildClient({ write: false }), readFileSync(join(root, 'client.js'), 'utf8'), 'run: node build-client.mjs');
});

test('the generated client takes React, the primitives and zod from the platform and bundles nothing else', async () => {
  const code = readFileSync(join(root, 'client.js'), 'utf8');
  const asked = new Set([...code.matchAll(/(?:^|[^\w.])require\(\s*(['"])([^'"]+)\1\s*\)/g)].map(match => match[2]).filter(id => !id.startsWith('.')));
  assert.deepEqual([...asked].sort(), ['@deepseek-ai/dsh-client-ui-primitives', 'react', 'zod']);
  assert.doesNotMatch(code, /Native Zod|__esModule|sourceMappingURL/);
  assert.ok(Buffer.byteLength(code) < 200 * 1024, 'no bundled library');
});

test('only dsh-client.cjs touches dsh: platform modules and ctx', () => {
  for (const name of files.filter(file => file !== 'dsh-client.cjs')) {
    const text = source(name);
    assert.doesNotMatch(text, /require\(\s*['"](?!\.)/, `${name} requires a platform module`);
    assert.doesNotMatch(text, /\bctx\b/, `${name} uses ctx`);
    assert.doesNotMatch(text, /\bremote\b\.\$mount/, name);
  }
  assert.match(source('dsh-client.cjs'), /require\('@deepseek-ai\/dsh-client-ui-primitives'\)/);
  assert.match(source('dsh-client.cjs'), /require\('react'\)/);
});

test('all copy is in strings.cjs: German, "Inference Brain" and "Rollen", never "Hermes Brain"', () => {
  const strings = require('../../client/strings.cjs');
  const text = JSON.stringify(strings, (key, value) => (typeof value === 'function' ? value(['X']) : value));
  assert.doesNotMatch(text, /Hermes/, 'a person never reads "Hermes"');
  assert.match(text, /Inference Brain/);
  for (const name of files.filter(file => !['strings.cjs', 'styles.cjs'].includes(file))) {
    const code = source(name).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(code, /[äöüÄÖÜß]/, `${name} holds a German word`);
    assert.doesNotMatch(code, /Inference Brain|Rollen|Orchestrator|Implementer/, `${name} holds copy`);
  }
  assert.equal(strings.SLOTS.map(slot => slot.id).join(), 'orchestrator,implementer');
  assert.ok(strings.SLOTS.every(slot => slot.label && slot.explain && slot.candidates));
});

test('the built client mounts the protocol and puts one entry in the last seat of the composer', async () => {
  const code = readFileSync(join(root, 'client.js'), 'utf8');
  const { document, styles } = fakeDocument();
  const exported = load(code, platformWith(), { document });
  assert.deepEqual(exported.inject, ['remote', 'remote.session', 'slots', 'modelDirectories', 'sessions']);
  const { ctx, registered, mounted, disposed, store } = fakeCtx();
  const dispose = await exported.apply(ctx);
  assert.equal(mounted.length, 1);
  assert.deepEqual(mounted[0].descriptors.map(descriptor => descriptor.id), ['dsh-hermes-roles#hermesRoles/get', 'dsh-hermes-roles#hermesRoles/set']);
  assert.equal(registered.length, 1);
  const { options, component } = registered[0];
  assert.equal(options.name, 'conversation.input.right');
  assert.equal(options.id, 'hermes-roles');
  assert.equal(options.order, Number.MAX_SAFE_INTEGER);
  const injected = options.inject('session-1');
  assert.equal(injected.available, true);
  assert.equal(injected.roleSeat.sessionId, 'session-1');
  assert.equal(options.inject().roleSeat.sessionId, undefined, 'the start screen has no conversation');
  assert.equal(options.inject('session-1').roleSeat, injected.roleSeat, 'one seat per conversation');
  assert.equal(injected.hooks.hermesNativeModel, store);
  assert.equal(styles.length, 1);
  assert.match(styles[0].textContent, /\.ibr-dialog/);
  assert.equal(typeof component, 'function');
  await dispose();
  assert.deepEqual(disposed.sort(), ['remote', 'slot-inject', 'ui']);
  assert.equal(styles.length, 0, 'the stylesheet goes with the plugin');
});

test('the slot component shows the button only for Inference Brain, never in a child conversation', async () => {
  const { document } = fakeDocument();
  const exported = load(readFileSync(join(root, 'client.js'), 'utf8'), platformWith(), { document });
  const { ctx, registered } = fakeCtx();
  await exported.apply(ctx);
  const { component, options } = registered[0];
  const hermes = { provider: 'hermesbrain', model: 'hermes-brain' };
  const props = (patch = {}) => ({ ...options.inject('s'), sessionId: 's', useHermesNativeModel: select => select({ current: hermes, pending: null }), useSession: select => select({ running: false }), ...patch });
  const shown = component(props());
  assert.equal(typeof shown.type, 'function');
  assert.equal(shown.props.hero, false);
  assert.equal(shown.props.locked, false);
  assert.equal(component(props({ useSession: select => select({ running: true }) })).props.locked, true);
  assert.equal(component(props({ available: false })), null);
  assert.equal(component(props({ useHermesNativeModel: select => select({ current: { provider: 'openai', model: 'hermes-brain' }, pending: null }) })), null);
  assert.equal(component(props({ useHermesNativeModel: select => select({ current: hermes, pending: { provider: 'openai', model: 'x' } }) })), null);
  const hero = component({ ...props(), roleSeat: options.inject().roleSeat });
  assert.equal(hero.props.hero, true);
});

test('a dsh update that removes a primitive turns the button into a named notice', async () => {
  const { document } = fakeDocument();
  const errors = [];
  const exported = load(readFileSync(join(root, 'client.js'), 'utf8'), platformWith(['SegmentedTabs', 'Modal']), { document, console: { ...console, error: (...args) => errors.push(args.join(' ')) } });
  const { ctx, registered } = fakeCtx();
  await exported.apply(ctx);
  assert.match(errors.join('\n'), /primitives missing: Modal, SegmentedTabs/);
  const { component, options } = registered[0];
  const shown = component({ ...options.inject('s'), sessionId: 's', useHermesNativeModel: select => select({ current: { provider: 'hermesbrain', model: 'hermes-brain' }, pending: null }), useSession: select => select({ running: false }) });
  const button = shown.type();
  assert.equal(button.type, 'button');
  assert.equal(button.props.disabled, true);
  assert.equal(button.props['data-kind'], 'incompatible');
  assert.match(button.props.title, /Modal, SegmentedTabs/);
  assert.equal(button.children[0].children[0], 'Rollen: nicht kompatibel');
});

test('a dsh update that removes a service stops the mount with one message that names it', async () => {
  const { document } = fakeDocument();
  const errors = [];
  const exported = load(readFileSync(join(root, 'client.js'), 'utf8'), platformWith(), { document, console: { ...console, error: (...args) => errors.push(args.join(' ')) } });
  const { ctx, mounted } = fakeCtx({ omit: ['slots.inject', 'sessions.subagentAddress'] });
  await assert.rejects(() => exported.apply(ctx), /does not offer ctx\.slots\.inject, ctx\.sessions\.subagentAddress/);
  assert.equal(mounted.length, 0, 'nothing is mounted');
  assert.match(errors.join('\n'), /apply failed/);
});

test('a platform without zod fails at mount, not later', async () => {
  const { document } = fakeDocument();
  const noZod = id => { if (id === 'zod') throw new Error('client-modules: require("zod") missed the module table'); return platformWith()(id); };
  const exported = load(readFileSync(join(root, 'client.js'), 'utf8'), noZod, { document, console: { ...console, error() {} } });
  await assert.rejects(() => exported.apply(fakeCtx().ctx), /zod/);
});

test('the embedded protocol and selection ids are the modules of the package', async () => {
  const { document } = fakeDocument();
  const exported = load(readFileSync(join(root, 'client.js'), 'utf8'), platformWith(), { document });
  assert.ok(exported.apply);
  const { makeRoleRemoteSpec } = await import('../../remote-spec.js');
  const { ownerOf } = await import('../../selection-id.js');
  assert.equal(typeof makeRoleRemoteSpec, 'function');
  const code = readFileSync(join(root, 'client.js'), 'utf8');
  assert.match(code, /function makeRoleRemoteSpec\(z\)/);
  assert.match(code, /function ownerOf\(id\)/);
  assert.equal(ownerOf('role:planner'), 'ib');
});
