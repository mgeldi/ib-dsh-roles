// Facts of a route that the earlier plugin's tests held and the source tests of P2 do not state: the output limit of
// a short window, and a call that was prepared before its model left the catalog. Fake catalog, no socket, no port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { normalizeIb } from '../../sources/ib-catalog.js';
import { createIbSource } from '../../sources/ib-source.js';

const row = (key, context, extra = {}) => ({ key, display_name: key, context, backend_kind: 'ninfer', available: true, artifact_available: true,
  availability: 'available', capabilities: [], ...extra });

async function fixture(t, rows) {
  let current = rows, fetched = 0;
  const ctx = new Context(); await ctx.plugin(LlmRuntime);
  const catalog = { async get() { return { ...normalizeIb({ models: { models: current } }), fetchedAt: ++fetched }; } };
  const routing = { router: {}, registerModelKeys() { const handle = () => {}; handle.replace = () => {}; return handle; } };
  const source = createIbSource(ctx, { catalog, baseURL: 'http://127.0.0.1:9/v1', sharedRouting: routing });
  t.after(async () => { source.dispose(); await ctx.fiber.dispose(); });
  return { ctx, source, set: next => { current = next; } };
}

test('a short window leaves room for the messages: the output limit is a quarter of it', async t => {
  const f = await fixture(t, [row('short', 8192), row('long', 1048576)]);
  await f.source.snapshot();
  const info = async key => { const route = f.source.routeFor(key); return f.ctx.llm.resolveModelInfo(route.provider, route.model); };
  assert.equal((await info('short')).context.contextWindow, 8192);
  assert.equal((await info('short')).defaultMaxTokens, 2048);
  assert.equal((await info('long')).context.contextWindow, 1048576);
  assert.ok((await info('long')).defaultMaxTokens <= 262144, 'never more than a quarter of the window');
});

test('a call prepared before its model left the catalog keeps its facts; a new route for it is refused', async t => {
  const f = await fixture(t, [row('jarvis-voice', 1048576)]);
  await f.source.snapshot();
  const route = f.source.routeFor('jarvis-voice');
  const prepared = await f.ctx.llm.prepareCall({ ...route, maxTokens: 64 });
  f.set([row('different', 8192)]);
  await f.source.snapshot({ refresh: true });
  assert.throws(() => f.source.routeFor('jarvis-voice'), error => error.code === 'HERMES_CATALOG_KEY');
  assert.equal(prepared.context.contextWindow, 1048576, 'what the call captured is what it runs with');
  assert.equal((await f.ctx.llm.resolveModelInfo((f.source.routeFor('different')).provider, 'hermes-brain')).context.contextWindow, 8192);
});

test('a model whose metadata changes under the same key changes for the next call only', async t => {
  const f = await fixture(t, [row('jarvis-voice', 1048576)]);
  await f.source.snapshot();
  const route = f.source.routeFor('jarvis-voice');
  const prepared = await f.ctx.llm.prepareCall({ ...route, maxTokens: 64 });
  f.set([row('jarvis-voice', 32768, { capabilities: ['vision'] })]);
  await f.source.snapshot({ refresh: true });
  const current = await f.ctx.llm.resolveModelInfo(route.provider, route.model);
  assert.equal(current.context.contextWindow, 32768); assert.deepEqual(current.inputModalities, ['text', 'image']);
  assert.equal(prepared.context.contextWindow, 1048576); assert.deepEqual(prepared.inputModalities, ['text']);
});
