// Standalone stock routing against a synthetic IB control socket and gateway.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import * as routing from '../../runtime/index.js';

const route = { provider: 'hermesbrain', model: 'hermes-brain' };
const request = { ...route, maxTokens: 64, messages: [{ role: 'user', content: [{ type: 'text', text: 'Ready?' }] }] };
const collect = async iterable => { const chunks = []; for await (const chunk of iterable) chunks.push(chunk); return chunks; };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ib-routing-'));
  const socketPath = join(dir, 'control.sock');
  const state = { key: 'first', requests: [], controlCalls: [] };
  const gateway = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    state.requests.push({ path: req.url, token: req.headers.authorization, key: body.model });
    const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    emit({ content: 'Ready.' }, null); emit({}, 'stop'); res.end('data: [DONE]\n\n');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const control = createServer((req, res) => {
    state.controlCalls.push(req.url);
    const body = {
      '/models': { models: ['first', 'second'].map(key => ({ key, context: 16384, available: true, artifact_available: true, availability: 'available' })) },
      '/status': state.key ? { model: state.key, startup: { state: 'ready' } } : { model: null },
      '/gateway': { address: '127.0.0.1', port: gateway.address().port, listening: true },
    }[req.url];
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  control.listen(socketPath);
  await once(control, 'listening');
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    for (const server of [control, gateway]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(dir, { recursive: true, force: true });
  });
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(ctx => ctx.provide('credentials', { resolve: ref => ref === 'TEST_IB_TOKEN' ? { value: 'fixture-only-token' } : undefined }));
  await ctx.plugin(routing, { controlSocket: socketPath, apiKeyRef: 'TEST_IB_TOKEN' });
  return { ctx, state };
}

test('stock routing advertises Inference Brain and streams through its discovered gateway with the configured credential', async t => {
  const { ctx, state } = await fixture(t);
  assert.equal((await ctx.llm.listModels(route.provider))[0].id, route.model);
  assert.equal((await ctx.llm.resolveModelInfo(route.provider, route.model)).context.contextWindow, 16384);
  const chunks = await collect(ctx.llm.stream(request));
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta'), JSON.stringify(chunks));
  assert.deepEqual(state.requests, [{ path: '/v1/chat/completions', token: 'Bearer fixture-only-token', key: 'first' }]);
  assert.ok(!state.controlCalls.includes('/switch'));
});

test('a prepared generic call remembers the model it was prepared for and refuses a changed model', async t => {
  const { ctx, state } = await fixture(t);
  const prepared = await ctx.llm.prepareCall(request);
  state.key = 'second';
  const chunks = await collect(prepared.stream({ ...request, ...prepared.config }));
  assert.match(chunks.find(chunk => chunk.type === 'finish')?.reason?.failure?.message,
    /Inference Brain could not confirm the selected model/);
  assert.deepEqual(state.requests, []);
  assert.ok(!state.controlCalls.includes('/switch'));
});

test('the stock route stays visible with no loaded model and refuses generation until one is selected or running', async t => {
  const { ctx, state } = await fixture(t);
  state.key = undefined;
  assert.equal((await ctx.llm.listModels(route.provider))[0].id, route.model);
  const chunks = await collect(ctx.llm.stream(request));
  assert.equal(chunks.find(chunk => chunk.type === 'finish')?.reason?.failure?.code, 'HERMES_CATALOG_KEY');
  assert.deepEqual(state.requests, []);
  assert.ok(!state.controlCalls.includes('/switch'));
});
