import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { Session } from '@deepseek-ai/dsh-session';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { nativeChoiceProjection, ownRequestHeaderProjection, NATIVE_CHOICE_KEY, OWN_REQUEST_HEADER_KEY } from '../../projections.js';

const hermes = { provider: 'hermesbrain', model: 'hermes-brain' };
const cloud = { provider: 'cloud', model: 'cloud-model', reasoningEffort: 'xhigh' };
const event = (seq, type, data) => ({ seq, time: seq, type, data });

test('pure native choice fold keeps unconsumed intent and consumes only an exact provider/model/effort request', () => {
  let state = nativeChoiceProjection.init();
  state = nativeChoiceProjection.apply(state, event(0, 'model/selection', hermes));
  state = nativeChoiceProjection.apply(state, event(1, 'request/header', { header: { config: cloud } }));
  assert.deepEqual(state, { pending: hermes, lastUsed: cloud });
  state = nativeChoiceProjection.apply(state, event(2, 'request/header', { header: { config: hermes } }));
  assert.deepEqual(state, { pending: null, lastUsed: hermes });
  state = nativeChoiceProjection.apply(state, event(3, 'request/header', { header: { config: cloud } }));
  assert.deepEqual(state, { pending: null, lastUsed: cloud });
  const unchanged = nativeChoiceProjection.apply(state, event(4, 'session/end-seed', { inherited: true }));
  assert.equal(unchanged, state);
});

test('own-header fold uses durable inherited cut instead of lifecycle offset or marker inference', () => {
  let state = ownRequestHeaderProjection.init({}, 7);
  const initial = state;
  state = ownRequestHeaderProjection.apply(state, event(4, 'request/header', { header: { config: hermes } }));
  assert.equal(state, initial);
  state = ownRequestHeaderProjection.apply(state, event(7, 'request/header', { header: { config: cloud } }));
  assert.deepEqual(state, { inheritedEventCount: 7, ownHeaderConfig: cloud });
  assert.equal(ownRequestHeaderProjection.apply(state, event(8, 'session/end-seed', { inherited: true })), state,
    'a log-only inherited marker cannot reset a proven own header');
});

test('native registry materializes shared pure projections without direct live-log reads and reference-counts owners', async () => {
  const ctx = new Context(); await ctx.plugin(SessionProjectionRegistry);
  const first = ctx.sessionProjections.register(nativeChoiceProjection);
  const second = ctx.sessionProjections.register(nativeChoiceProjection);
  const own = ctx.sessionProjections.register(ownRequestHeaderProjection);
  try {
    const events = [event(0, 'model/selection', hermes), event(1, 'request/header', { header: { config: cloud }, reason: 'initial' })];
    const session = Session.create('projection-native-fixture', events);
    assert.deepEqual(ctx.sessionProjections.stateOf(session, NATIVE_CHOICE_KEY), { pending: hermes, lastUsed: cloud });
    assert.deepEqual(ctx.sessionProjections.stateOf(session, OWN_REQUEST_HEADER_KEY).ownHeaderConfig, cloud);
    first(); assert.ok(ctx.sessionProjections.stateOf(session, NATIVE_CHOICE_KEY));
    second(); assert.equal(ctx.sessionProjections.stateOf(session, NATIVE_CHOICE_KEY), undefined);
  } finally { first(); second(); own(); await ctx.fiber.dispose(); }
});
