// A declared endpoint as Orchestrator, with the real pieces together: the endpoints source reading the migrated file,
// the registry, the host, the policy and the compaction on native agents. Only the local routes are stand-ins (a local
// head that answers by itself and the native fixture's scripted workers); the endpoint speaks HTTP to a fake Anthropic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import { LlmError } from '../../dsh/sdk.js';
import * as RoleCompaction from '../../compaction.js';
import { RoleSelectionStore, roleSelectionDomainSpec } from '../../selection-store.js';
import { createRoleHost } from '../../host.js';
import { createSourceRegistry } from '../../sources/registry.js';
import { createEndpointsSource } from '../../sources/endpoints-source.js';
import { ownerOf } from '../../selection-id.js';
import { fixture, prompt, MODEL } from './policy-fixture.mjs';

const KEY = 'cloud:opus-5-5';
const SECRET = 'fixture-only-credential';
const generic = { provider: 'hermesbrain', model: 'hermes-brain' };
const sha = id => createHash('sha256').update(id).digest('hex');
const ibProvider = id => 'hermesbrain-role-' + sha(id);
const noSecret = (value, label) => assert.equal(JSON.stringify(value, (_k, v) => v instanceof Error ? { message: v.message, code: v.code, cause: String(v.cause) } : v).includes(SECRET), false, label);

const event = (name, data) => [name, { type: name, ...data }];
const start = id => event('message_start', { message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
const textReply = (value, id = 'msg_text') => [start(id),
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: value } }),
  event('content_block_stop', { index: 0 }),
  event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }), event('message_stop', {})];
const toolReply = (name, input, id = 'msg_tool') => [start(id),
  event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_fixture', name, input: {} } }),
  event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }),
  event('content_block_stop', { index: 0 }),
  event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }), event('message_stop', {})];

async function anthropicServer(script = () => textReply('Ready.')) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [name, data] of script(requests.length, body)) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { requests, url: `http://127.0.0.1:${server.address().port}`,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

class Credentials extends Service {
  constructor(ctx, { values }) { super(ctx, 'credentials'); this.values = values; }
  async resolve(ref) { const value = this.values.get(String(ref)); return value === undefined ? undefined : { value }; }
}
/** A local Orchestrator stand-in behind an owned alias route; its transport is irrelevant to the endpoint. */
class LocalHead extends LlmAdapter {
  async resolveModel(provider, model) {
    return { provider, id: model, name: 'Inference Brain', inputModalities: ['text'], context: { contextWindow: 1048576 }, defaultMaxTokens: 32768 };
  }
  async *stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'Local head.' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Local head.' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

/** Inference Brain as the native fixture can serve it: `swift` is the local head, `coder` and `ninfer` the scripted workers. */
function localSource() {
  const providers = { swift: ibProvider('swift'), coder: 'coder', ninfer: 'ninfer' };
  return { id: 'ib', owns: id => ownerOf(id) === 'ib',
    async snapshot() { return { status: 'ok', groups: [{ id: 'ib-models', tier: 'all', order: 100, entries: Object.keys(providers).map(key =>
      ({ id: key, kind: 'model', label: key, slots: ['orchestrator', 'implementer'], selectable: true })) }] }; },
    routeFor(id) { if (!providers[id]) throw new LlmError('absent', 'HERMES_CATALOG_KEY'); return Object.freeze({ provider: providers[id], model: MODEL }); },
    compactRouteFor(id) { if (!providers[id]) throw new LlmError('absent', 'HERMES_CATALOG_KEY'); return Object.freeze({ provider: providers[id] + '-compact', model: MODEL }); },
    compactRouteForRoute(provider, model) { return Object.values(providers).includes(provider) ? Object.freeze({ provider: provider + '-compact', model }) : undefined; },
    dispose() {} };
}

async function integrated({ pair, script, secret = SECRET, parentProgram = () => [] } = {}) {   // secret: null = no credential
  const server = await anthropicServer(script);
  const dir = await mkdtemp(join(tmpdir(), 'endpoints-integration-'));
  const file = join(dir, 'model-endpoints.yaml');
  await copyFile(new URL('../fixtures/endpoints-migrated.yaml', import.meta.url), file);
  await writeFile(file, (await readFile(file, 'utf8')).replace('protocol: anthropic-messages', `protocol: anthropic-messages\n    baseURL: ${server.url}`));
  let value = structuredClone(roleSelectionDomainSpec.global.initial);
  const store = new RoleSelectionStore({ global: { get: () => value, set: async next => { value = structuredClone(next); } } });
  if (pair) await store.choose(undefined, pair);
  let host, endpoints;
  const f = await fixture({ mount: false, pin: false, parentProgram, makeRoles: async ctx => {
    await ctx.plugin(Credentials, { values: new Map(secret === null ? [] : [['ANTHROPIC_API_KEY', secret]]) });
    ctx.llm.registerAdapter([ibProvider('swift'), ibProvider('swift') + '-compact'], new LocalHead());
    const registry = createSourceRegistry();
    registry.add(localSource());
    registry.add(endpoints = await createEndpointsSource(ctx, { file }));
    // The root's own default is the generic Hermes entry, which puts a fresh root in role mode.
    const hostCtx = ctx.isolate('agentDefaultModel'); hostCtx.provide('agentDefaultModel', { currentSelection: () => generic });
    return host = await createRoleHost(hostCtx, { sources: registry, store });
  } });
  await f.mountPolicy();
  const dispose = f.dispose;
  return { ...f, host, store, endpoints, server, route: endpoints.routeFor(KEY),
    /** The user picks Hermes Brain in the native model picker; the policy then applies the saved route. */
    async pickHermes(agent) { agent.model.select(generic); await f.ctx.parallel('hermes-roles/changed', agent.id); },
    async dispose() { try { await dispose(); } finally { endpoints.dispose(); await server.close(); await rm(dir, { recursive: true, force: true }); } } };
}

test('role mode survives the policy applying the endpoint route, while a plain native Opus pick suspends it', async () => {
  const f = await integrated({ pair: { orchestrator: 'swift', implementer: null } });
  try {
    const agent = await f.agent('cloud-root');
    assert.equal(f.host.isRoleModeFor(agent), true);
    const state = await f.host.get({ sessionId: agent.id });
    assert.deepEqual(state.groups.find(group => group.id === 'endpoints').entries.map(entry => [entry.id, entry.selectable]), [[KEY, true], ['cloud:sonnet-5-5', true]]);
    // Saving the endpoint as Orchestrator through the host: the policy applies its route as the native selection.
    await f.host.set({ sessionId: agent.id, pair: { orchestrator: KEY, implementer: null }, expectedRevision: state.revision });
    assert.deepEqual({ ...agent.model.current() }, { ...f.route }, 'the route of the endpoint, with its effort');
    assert.deepEqual({ ...f.host.nativeSelectionFor(agent) }, { ...f.route });
    assert.equal(f.host.isRoleModeFor(agent), true, 'the hidden alias keeps role mode, the button and the saved pair alive');
    assert.deepEqual(f.host.recordFor(agent).pair, { orchestrator: KEY, implementer: null });

    await prompt(f.ctx, agent, 'Plan the change.');
    assert.equal(f.server.requests.length, 1);
    assert.equal(f.adapter.requests.length, 0, 'the local scripted model got nothing');
    const [wire] = f.server.requests;
    assert.equal(wire.body.model, 'claude-opus-5-5'); assert.equal(wire.headers['x-api-key'], SECRET);
    assert.match(JSON.stringify(wire.body), /"effort":"xhigh"/);
    assert.equal(wire.body.max_tokens, 128_000, 'policy output reservation stays within the model maximum');
    const header = agent.session.requestHeader().config;
    assert.equal(header.provider, f.route.provider); assert.equal(header.model, 'hermes-brain'); assert.equal(header.reasoningEffort, 'xhigh');
    assert.equal(f.host.isRoleModeFor(agent), true, 'still true after the request header consumed the pending selection');

    // The user's own native pick of plain anthropic/claude-opus-5-5 is a native cloud selection.
    agent.model.select({ provider: 'anthropic', model: 'claude-opus-5-5' });
    await f.ctx.parallel('hermes-roles/changed', agent.id);
    assert.equal(f.host.isRoleModeFor(agent), false);
    assert.deepEqual(f.host.recordFor(agent).pair, { orchestrator: KEY, implementer: null }, 'the saved pair is preserved, only suspended');
    assert.deepEqual({ ...agent.model.current() }, { provider: 'anthropic', model: 'claude-opus-5-5' }, 'the policy never overrides a native cloud choice');
    await assert.rejects(f.host.set({ sessionId: agent.id, pair: { orchestrator: 'swift', implementer: null } }), error => error.code === 'native-selection-changed');
    await f.pickHermes(agent);
    assert.equal(f.host.isRoleModeFor(agent), true);
    assert.deepEqual({ ...f.host.nativeSelectionFor(agent) }, { ...f.route }, 'returning to Hermes re-applies the saved endpoint route');
  } finally { await f.dispose(); }
});

test('a saved reasoning level drives the endpoint main route and the request header, not the file default', async () => {
  const f = await integrated({ pair: { orchestrator: 'swift', implementer: null } });
  try {
    const agent = await f.agent('cloud-level');
    const state = await f.host.get({ sessionId: agent.id });
    // The user saves a level below the file default (xhigh); the route must carry the saved level, never a substitution.
    await f.host.set({ sessionId: agent.id, pair: { orchestrator: KEY, implementer: null, efforts: { orchestrator: 'low' } }, expectedRevision: state.revision });
    const route = f.endpoints.routeFor(KEY, 'low');
    assert.equal(route.reasoningEffort, 'low');
    assert.deepEqual({ ...agent.model.current() }, { ...route }, 'the root runs the endpoint route at the saved level');
    assert.equal(agent.model.current().reasoningEffort, 'low', 'the saved level, not the file default, is the live selection');
    await prompt(f.ctx, agent, 'Plan the change.');
    assert.equal(f.server.requests.length, 1);
    const [wire] = f.server.requests;
    assert.match(JSON.stringify(wire.body), /"effort":"low"/);
    assert.doesNotMatch(JSON.stringify(wire.body), /"effort":"xhigh"/, 'the file default never overrides the saved level');
    const header = agent.session.requestHeader().config;
    assert.equal(header.reasoningEffort, 'low', 'the request header carries the saved level');
  } finally { await f.dispose(); }
});

test('an endpoint as Orchestrator delegates to the local worker route and the managed child keeps its own options', async () => {
  const program = count => count === 1
    ? toolReply('subagent', { description: 'Fixture memory task', prompt: 'Return DONE. No tools.' })
    : textReply('All delegated work reviewed.');
  const f = await integrated({ pair: { orchestrator: KEY, implementer: 'coder' }, script: program });
  try {
    const agent = await f.agent('cloud-deleg');
    assert.deepEqual({ ...f.host.nativeSelectionFor(agent) }, { ...f.route });
    await prompt(f.ctx, agent, 'Delegate one bounded task, then finish.');
    // Parent turns: the tool call, the acknowledgement of the child id, then the woken review of its result.
    assert.ok(f.server.requests.length >= 2);
    assert.ok(f.server.requests.every(request => request.body.model === 'claude-opus-5-5'));
    assert.match(JSON.stringify(f.server.requests[0].body), /subagent/);
    assert.match(JSON.stringify(f.server.requests[1].body), /tool_result/);
    assert.match(JSON.stringify(f.server.requests.at(-1).body), /DONE/, 'the review turn sees the local child result');
    const children = f.adapter.requests.filter(request => request.provider === 'coder');
    assert.equal(children.length, 1, 'the child ran on the local worker route, not on the endpoint');
    assert.equal(children[0].model, MODEL); assert.equal(children[0].maxTokens, 32768);
    assert.deepEqual(f.mounted, ['hermes-roles-implementer'], 'the child runs under the Implementer preset');
    assert.ok(f.adapter.requests.every(request => request.provider === 'coder'), 'no endpoint-routed request reached the local model');
    assert.equal(f.adapter.workerPeak, 1);
    noSecret(children, 'child request options');
  } finally { await f.dispose(); }
});

test('compaction for an endpoint pair uses the compact alias with bounded numbers and the lowest thinking, whatever the saved level', async () => {
  // The saved Orchestrator level is the endpoint's highest; the compaction request must still drop to the lowest level.
  const f = await integrated({ pair: { orchestrator: KEY, implementer: null, efforts: { orchestrator: 'max' } }, script: () => textReply('Fixture summary.') });
  const group = f.preset.ctx.isolate('compaction').isolate('tokenMeter');
  try {
    await group.plugin(TokenMeter);
    const fiber = await group.plugin(RoleCompaction, { legacyCompaction: { auto: true, summarizationProvider: 'baseline', summarizationModel: MODEL,
      maxTokens: 300_000, headroomTokens: 400_000, thresholdRatio: 0.6, retainRatio: 0.5 } });
    await fiber.await();
    const agent = await f.agent('cloud-compact');
    const compact = f.host.compactRouteFor(KEY);
    assert.equal(compact.provider, f.route.provider + '-compact');
    assert.equal(compact.reasoningEffort, 'low', 'compaction keeps the lowest level whatever the saved Orchestrator level is');
    const engine = await group.get('compaction').engineFor(agent);
    assert.equal(engine.config.summarizationProvider, compact.provider); assert.equal(engine.config.summarizationModel, 'hermes-brain');
    // One eighth of the 1,000,000 window caps every budget, whatever the legacy preset asked for.
    assert.equal(engine.config.headroomTokens, 125_000); assert.equal(engine.config.maxTokens, 125_000);
    assert.equal(engine.config.retainRatio, 0.2);
    await engine.summarize({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep this fixture fact.' }] }], tools: [] }, agent);
    const body = f.server.requests.at(-1).body;
    assert.equal(body.model, 'claude-opus-5-5'); assert.equal(body.max_tokens, 125_000);
    assert.match(JSON.stringify(body), /"effort":"low"/);
    assert.doesNotMatch(JSON.stringify(body), /"effort":"max"/, 'the saved high level never reaches the compaction request');
    assert.doesNotMatch(JSON.stringify(body), /xhigh/);
    assert.equal(f.adapter.requests.length, 0);
  } finally { await f.dispose(); }
});

test('a missing key in a live managed root fails the request visibly and reaches no other model', async () => {
  const f = await integrated({ pair: { orchestrator: KEY, implementer: 'coder' }, secret: null });
  try {
    const agent = await f.agent('cloud-nokey');
    const state = await f.host.get({ sessionId: agent.id });
    const entry = state.groups.find(group => group.id === 'endpoints').entries[0];
    assert.deepEqual([entry.selectable, entry.reason, entry.keyRef], [false, 'missing-key', 'ANTHROPIC_API_KEY'], 'the dialog says which key is missing');
    await prompt(f.ctx, agent, 'Plan.');
    assert.deepEqual(f.server.requests, []);
    assert.deepEqual(f.adapter.requests, [], 'no fallback to the scripted local or baseline model');
    const failure = [...agent.session.ownEvents()].map(item => JSON.stringify(item)).join('\n');
    assert.match(failure, /MISSING_CREDENTIAL|credential/i);
    noSecret(failure, 'session log');
    await assert.rejects(f.host.set({ sessionId: agent.id, pair: { orchestrator: 'cloud:sonnet-5-5', implementer: 'coder' } }),
      error => error.code === 'unavailable-model' && /credential/.test(error.message), 'a choice of a key-less endpoint is refused with the reason');
  } finally { await f.dispose(); }
});
