// The session-projection registry of the installed runtime, as host.js and compaction.js use it: the registration is
// awaited, answers a handle, and the handle folds a session's committed events. Also the fields of a session the host reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { makeSession, sessionPlugins } from '../session-runtime.mjs';
import { nativeChoiceProjection, ownRequestHeaderProjection } from '../../projections.js';

const hermes = { provider: 'hermesbrain', model: 'hermes-brain' };
const cloud = { provider: 'cloud', model: 'cloud-model', reasoningEffort: 'xhigh' };
const event = (seq, type, data) => ({ seq, time: seq, type, data });
const sessionOf = ctx => makeSession(ctx, 'contract-session', [event(0, 'model/selection', hermes), event(1, 'request/header', { header: { config: cloud }, reason: 'initial' })]);

async function registry() {
  const ctx = new Context();
  for (const plugin of sessionPlugins) await ctx.plugin(plugin);
  return ctx;
}

test('register is awaitable and answers a handle with stateOf, readerFor and dispose', async () => {
  const ctx = await registry();
  try {
    const registration = ctx.sessionProjections.register(nativeChoiceProjection);
    assert.equal(typeof registration.then, 'function', 'a thenable: host.js awaits it');
    assert.equal(typeof registration, 'function', 'and still the legacy disposer');
    const handle = await registration;
    assert.deepEqual(Object.keys(handle).sort(), ['dispose', 'readerFor', 'stateOf']);
    await handle.dispose();
  } finally { await ctx.fiber.dispose(); }
});

test('the handle folds the events of a session with the plugin\'s own definitions', async () => {
  const ctx = await registry();
  try {
    const choice = await ctx.sessionProjections.register(nativeChoiceProjection);
    const header = await ctx.sessionProjections.register(ownRequestHeaderProjection);
    const session = await sessionOf(ctx);
    assert.deepEqual(choice.stateOf(session), { pending: hermes, lastUsed: cloud });
    assert.deepEqual(header.stateOf(session).ownHeaderConfig, cloud);
    assert.deepEqual(choice.readerFor(session)(), choice.stateOf(session));
    await choice.dispose();
    assert.deepEqual(choice.readerFor(session)(), { pending: hermes, lastUsed: cloud }, 'a reader outlives its registration');
    await header.dispose();
  } finally { await ctx.fiber.dispose(); }
});

test('a key registered twice is shared and reference counted', async () => {
  const ctx = await registry();
  try {
    const first = await ctx.sessionProjections.register(nativeChoiceProjection);
    const second = await ctx.sessionProjections.register(nativeChoiceProjection);
    const session = await sessionOf(ctx);
    assert.deepEqual(first.stateOf(session), second.stateOf(session));
    await first.dispose();
    assert.deepEqual(second.stateOf(session), { pending: hermes, lastUsed: cloud }, 'the second owner still reads');
    await second.dispose();
  } finally { await ctx.fiber.dispose(); }
});

test('a session has the fields host.js reads: header, seq, firstLiveSeq and inheritedEventCount', async t => {
  const ctx = await registry();
  t.after(() => ctx.fiber.dispose());
  const session = await sessionOf(ctx);
  assert.equal(typeof session.header, 'object');
  assert.equal(session.header.version, 4);
  assert.ok(Number.isSafeInteger(session.seq) && session.seq >= 2);
  assert.ok(Number.isSafeInteger(session.firstLiveSeq));
  assert.equal(session.inheritedEventCount, 0);
  assert.equal(session.header.isSeeded, false);
  assert.equal(session.header.origin, undefined, 'a root has no origin: ordinaryRoot() relies on that');
});
