// The Typert registry and gateway of the installed runtime, with the registration index.js makes: hand-built descriptors,
// `Remote()` called as a decorator, a strict codec per parameter and result. A service that is not declared is not reachable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import TypertGateway from '@deepseek-ai/dsh-api-gateway';
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access';
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol';
import { Remote, TypertRemoteService, zod as z } from '../../dsh/sdk.js';

const PACKAGE = 'dsh-contract-probe';
const codec = (name, schema) => ({ mode: 'strict', typeSymbol: `${PACKAGE}/client#${name}`, create: () => schema });
const request = z.object({ sessionId: z.string().min(1).optional() }).strict();
const state = z.object({ ok: z.boolean(), seen: z.string().nullable() }).strict();
const descriptor = method => ({ id: `${PACKAGE}#probe/${method}`, service: 'contractProbe', namespace: 'contractProbe', method,
  invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('Request', request) }],
  cancellation: { parameter: 'signal' }, result: codec('State', state) });

// What index.js does: methods marked remote by hand, initializers collected, one service class.
const initializers = [];
class ProbeService extends TypertRemoteService {
  constructor(ctx, calls) {
    super(ctx, 'contractProbe');
    this.calls = calls;
    for (const initialize of initializers) initialize.call(this);
  }
  get(requestValue, signal) { this.calls.push({ method: 'get', requestValue, signal }); return { ok: true, seen: requestValue.sessionId ?? null }; }
  hidden() { return { ok: false, seen: null }; }
}
Remote(ProbeService.prototype.get, { kind: 'method', name: 'get', private: false, static: false, addInitializer: fn => initializers.push(fn) });

async function mounted() {
  const ctx = new Context();
  await ctx.plugin(TypertRegistry);
  await ctx.plugin(RemoteAccess);   // the gateway injects it since 0.2.2-rc.1
  await ctx.plugin(TypertGateway, {});
  const calls = [];
  new ProbeService(ctx, calls);
  const dispose = ctx.typert.register({ package: PACKAGE, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: [descriptor('get')] });
  await ctx.fiber.await();
  // Every caller names its peer; an in-process owner is what a test of the host side stands in for.
  const peer = { id: 'contract-peer', ctx, principal: { kind: 'owner' }, signal: new AbortController().signal, interactions: 'none', dispose: async () => {} };
  const invoke = (method, args, signal) => ctx.typertGateway.invoke({ namespace: 'contractProbe', method, args, signal, peer });
  return { ctx, calls, invoke, async close() { dispose(); await ctx.fiber.dispose(); } };
}

test('a service registered the way index.js does is reached through the gateway, with the signal carried through', async () => {
  const t = await mounted();
  try {
    assert.deepEqual(remoteMethods(t.ctx.contractProbe).map(item => item.method), ['get']);
    const signal = new AbortController().signal;
    assert.deepEqual(await t.invoke('get', { request: { sessionId: 's1' } }, signal), { ok: true, seen: 's1' });
    assert.equal(t.calls[0].signal, signal);
    assert.deepEqual(await t.invoke('get', { request: {} }), { ok: true, seen: null });
  } finally { await t.close(); }
});

test('the gateway is strict: an unknown key, a wrong type, an extra argument and an unmarked method are refused', async () => {
  const t = await mounted();
  try {
    await assert.rejects(t.invoke('get', { request: { sessionId: 's1', privatePath: '/secret' } }), /invalid|validation|unexpected/i);
    await assert.rejects(t.invoke('get', { request: { sessionId: 7 } }), /invalid|validation|unexpected/i);
    await assert.rejects(t.invoke('get', { request: {}, extra: true }), /invalid|validation|unexpected/i);
    await assert.rejects(t.invoke('hidden', { request: {} }));
    assert.equal(t.calls.length, 0, 'nothing reached the service');
  } finally { await t.close(); }
});
