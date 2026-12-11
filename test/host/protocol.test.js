// The registration index.js makes, with the real descriptors of remote-spec.js: the gateway of the installed runtime
// dispatches get and set strictly and reaches nothing else of the service (not refresh, not the routes).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import TypertGateway from '@deepseek-ai/dsh-api-gateway';
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access';
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol';
import { HermesRoleService, registerRoleProtocol } from '../../index.js';

const state = JSON.parse(await readFile(new URL('../fixtures/state-roles.json', import.meta.url), 'utf8'));

test('native Gateway strictly dispatches role get/set without exposing runtime helpers', async () => {
  const ctx = new Context();
  await ctx.plugin(TypertRegistry);
  await ctx.plugin(RemoteAccess);
  await ctx.plugin(TypertGateway, {});
  let saved, carriedSignal;
  const refreshed = [];
  new HermesRoleService(ctx, {
    get: async (_request, { signal }) => { carriedSignal = signal; return state; },
    set: async request => { saved = request; return state; },
    refresh: async () => { refreshed.push(true); },
    routeFor: () => { throw new Error('must not be reachable'); },
  });
  const dispose = registerRoleProtocol(ctx);
  try {
    await ctx.fiber.await();
    assert.deepEqual(remoteMethods(ctx.hermesRoles).map(x => x.method), ['get', 'set']);
    const peer = { id: 'protocol-peer', ctx, principal: { kind: 'owner' }, signal: new AbortController().signal, interactions: 'none', dispose: async () => {} };
    const signal = new AbortController().signal;
    const invoke = (method, args, own = signal) => ctx.typertGateway.invoke({ namespace: 'hermesRoles', method, args, signal: own, peer });
    assert.deepEqual(await invoke('get', { request: {} }), state);
    assert.equal(carriedSignal, signal);
    await invoke('set', { request: { pair: { orchestrator: 'role:planner', implementer: null }, expectedRevision: 0 } });
    assert.deepEqual(saved.pair, { orchestrator: 'role:planner', implementer: null });
    await assert.rejects(invoke('set', { request: { pair: { orchestrator: 'role:planner' } } }), /invalid|validation|unexpected/i);
    await assert.rejects(invoke('get', { request: { privatePath: '/secret' } }), /invalid|validation|unexpected/i);
    await assert.rejects(invoke('get', { request: {}, extra: true }), /invalid|validation|unexpected/i);
    for (const method of ['routeFor', 'refresh', 'recordFor', 'ensureForAgent', 'compactRouteFor']) await assert.rejects(invoke(method, { request: {} }), undefined, method);
    assert.deepEqual(refreshed, [], 'the refresh of the policy is not a remote method');
  } finally { dispose(); await ctx.fiber.dispose(); }
});
