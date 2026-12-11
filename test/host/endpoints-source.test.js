import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { zod } from '../../dsh/sdk.js';
import { makeRoleRemoteSpec } from '../../remote-spec.js';
import { createEndpointsSource, endpointProvider } from '../../sources/endpoints-source.js';

// Everything is fake: a fake Anthropic server and a fake OpenAI-compatible server on loopback, no network, no real key.
const SECRET = 'fixture-only-credential';
const LAB_SECRET = 'lab-fixture-secret-0123456789abcdef';
const OPUS = 'cloud:opus-5-5', SONNET = 'cloud:sonnet-5-5', LAB = 'cloud:lab-coder';
const alias = key => 'hermesbrain-role-cloud-' + createHash('sha256').update(key).digest('hex');
const text = (role, value) => ({ role, content: [{ type: 'text', text: value }] });
const collect = async iterable => { const chunks = []; for await (const chunk of iterable) chunks.push(chunk); return chunks; };
const finishOf = chunks => chunks.find(chunk => chunk.type === 'finish');
const noSecret = (value, label) => {
  const json = JSON.stringify(value, (_k, v) => v instanceof Error ? { message: v.message, code: v.code, cause: String(v.cause) } : v);
  for (const secret of [SECRET, LAB_SECRET]) assert.equal(json.includes(secret), false, label);
};
const fixtureText = async name => readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const { entry: entrySchema } = makeRoleRemoteSpec(zod).schemas;

const event = (name, data) => [name, { type: name, ...data }];
const anthropicReply = (value, model) => [
  event('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: value } }),
  event('content_block_stop', { index: 0 }),
  event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }), event('message_stop', {})];

async function listen(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    requests.push(request);
    handler(request, res);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { requests, url: `http://127.0.0.1:${server.address().port}`,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
/** Speaks Anthropic's Messages SSE. */
const anthropicServer = () => listen((request, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [name, data] of anthropicReply('Ready.', request.body?.model)) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
});
/** Speaks the OpenAI-compatible chat completions stream. */
const openaiServer = () => listen((request, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta, finish, extra = {}) => `data: ${JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1,
    model: request.body?.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  res.write(chunk({ role: 'assistant', content: 'Ready.' }, null));
  res.write(chunk({}, 'stop', { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  res.end('data: [DONE]\n\n');
});

class Credentials extends Service {
  constructor(ctx, { values }) { super(ctx, 'credentials'); this.values = values; this.asked = []; }
  async resolve(ref) { this.asked.push(String(ref)); const value = this.values.get(String(ref)); return value === undefined ? undefined : { value }; }
}

/** The declaration of the design with both fake servers behind it. */
const declaration = (anthropic, openai) => `version: 1
endpoints:
  - id: anthropic
    label: Anthropic API
    protocol: anthropic-messages
    baseURL: ${anthropic}
    apiKeyRef: ANTHROPIC_API_KEY
    models:
      - { id: opus-5-5, model: claude-opus-5-5, label: Claude Opus 5.5 · API · xhigh, reasoningEffort: xhigh }
      - { id: sonnet-5-5, model: claude-sonnet-5-5, label: Claude Sonnet 5.5 · API · xhigh, reasoningEffort: xhigh }
  - id: lab
    label: Lab server
    protocol: openai-completions
    baseURL: ${openai}/v1
    apiKeyRef: LAB_API_KEY
    models:
      - { id: lab-coder, model: coder-v2, label: Lab Coder, context: 131072, slots: [orchestrator, implementer] }
  - id: lab-open
    label: Lab server without a key
    protocol: openai-completions
    baseURL: ${openai}/v1
    models:
      - { id: lab-open, model: open-v1, label: Lab Open, context: 8192, vision: true }
`;

let stampCounter = 0;
/** Writes the file and gives it a modification time no earlier write had, so a change is seen whatever the size. */
async function write(file, content) {
  await writeFile(file, content);
  const when = new Date(Date.now() + 10_000 * ++stampCounter);
  await utimes(file, when, when);
}

async function fixture(t, { content, keys = { ANTHROPIC_API_KEY: SECRET, LAB_API_KEY: LAB_SECRET } } = {}) {
  const [anthropic, openai] = await Promise.all([anthropicServer(), openaiServer()]);
  const directory = await mkdtemp(join(tmpdir(), 'endpoints-source-'));
  const file = join(directory, 'model-endpoints.yaml');
  const ctx = new Context(); await ctx.plugin(LlmRuntime);
  const values = new Map(Object.entries(keys));
  await ctx.plugin(Credentials, { values });
  const own = content === undefined ? declaration(anthropic.url, openai.url) : typeof content === 'function' ? content(anthropic.url, openai.url) : content;   // null: no file
  if (own !== null) await write(file, own);
  const source = await createEndpointsSource(ctx, { file });
  t.after(async () => { source.dispose(); await ctx.fiber.dispose(); await Promise.all([anthropic.close(), openai.close()]); await rm(directory, { recursive: true, force: true }); });
  return { ctx, source, file, directory, values, anthropic, openai, credentials: ctx.get('credentials'),
    declaration: () => declaration(anthropic.url, openai.url),
    entries: async options => (await source.snapshot(options)).groups[0].entries,
    request(route, extra = {}) { return { ...route, messages: [text('system', 'Stable instructions.'), text('user', 'Plan the work.')], maxTokens: 64, ...extra }; } };
}

test('the source implements the interface, owns the cloud: prefix and registers one adapter route pair per model', async t => {
  const f = await fixture(t);
  assert.equal(f.source.id, 'cloud');
  for (const id of [OPUS, 'cloud:anything', 'cloud:a.b_c-d']) assert.equal(f.source.owns(id), true, id);
  for (const id of ['role:planner', 'qwen3.8-flash-next-swift', 'ib:x', 'other:x', 'cloud:', 'cloud', '', undefined, 3]) assert.equal(f.source.owns(id), false, String(id));
  const providers = f.ctx.llm.listProviders().map(provider => provider.id).sort();
  assert.deepEqual(providers, [OPUS, SONNET, LAB, 'cloud:lab-open'].flatMap(key => [alias(key), alias(key) + '-compact']).sort());
});

test('the selection ids of the migrated file resolve to the routes saved conversations know', async t => {
  const migrated = (await fixtureText('endpoints-migrated.yaml')).replace('protocol: anthropic-messages', 'protocol: anthropic-messages\n    baseURL: BASE');
  const f = await fixture(t, { content: (anthropic) => migrated.replace('BASE', anthropic) });
  assert.deepEqual((await f.entries()).map(entry => entry.id), [OPUS, SONNET]);
  for (const key of [OPUS, SONNET]) {
    const route = f.source.routeFor(key), compact = f.source.compactRouteFor(key);
    assert.deepEqual({ ...route }, { provider: alias(key), model: 'hermes-brain', reasoningEffort: 'xhigh' });
    assert.equal(route.provider, endpointProvider(key));
    assert.match(route.provider, /^hermesbrain-role-cloud-[a-f0-9]{64}$/);
    assert.deepEqual({ ...compact }, { provider: alias(key) + '-compact', model: 'hermes-brain', reasoningEffort: 'low' });
    assert.ok(Object.isFrozen(route) && Object.isFrozen(compact));
    assert.equal(f.source.compactRouteForRoute(route.provider, route.model), compact);
    assert.equal(f.source.compactRouteForRoute(compact.provider, compact.model), compact);
  }
  const info = await f.ctx.llm.resolveModelInfo(alias(OPUS), 'hermes-brain');
  assert.equal(info.name, 'Claude Opus 5.5 · API · xhigh');
  assert.equal(info.context.contextWindow, 1_000_000);
  assert.deepEqual(info.inputModalities, ['text', 'image']);
  assert.equal(info.defaultMaxTokens, 128_000);
  assert.equal(info.reasoning.defaultEffort, 'xhigh');
  assert.deepEqual(await f.ctx.llm.listModels(alias(OPUS)), [], 'the native picker keeps its one generic entry');
});

test('a snapshot is the endpoints group of the interface, built from an allowlist', async t => {
  const f = await fixture(t);
  const snapshot = await f.source.snapshot();
  assert.deepEqual(snapshot, { status: 'ok', groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: [
    { id: OPUS, kind: 'endpoint', label: 'Claude Opus 5.5 · API · xhigh', context: 1_000_000, vision: true, engine: 'api', slots: ['orchestrator'], selectable: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'xhigh' },
    { id: SONNET, kind: 'endpoint', label: 'Claude Sonnet 5.5 · API · xhigh', context: 1_000_000, vision: true, engine: 'api', slots: ['orchestrator'], selectable: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'xhigh' },
    { id: LAB, kind: 'endpoint', label: 'Lab Coder', context: 131072, vision: false, engine: 'api', slots: ['orchestrator', 'implementer'], selectable: true },
    { id: 'cloud:lab-open', kind: 'endpoint', label: 'Lab Open', context: 8192, vision: true, engine: 'api', slots: ['orchestrator'], selectable: true }] }] });
  noSecret(snapshot, 'snapshot');
  for (const entry of snapshot.groups[0].entries) assert.deepEqual(entrySchema.parse(entry), entry, 'the strict wire schema of protocol 2 accepts every entry unchanged');
  const text = JSON.stringify(snapshot);
  for (const forbidden of ['ANTHROPIC_API_KEY', 'LAB_API_KEY', f.directory, f.anthropic.url, '127.0.0.1', 'claude-opus-5-5', 'coder-v2'])
    assert.equal(text.includes(forbidden), false, forbidden);
  assert.equal((await f.source.snapshot()).groups[0].entries !== snapshot.groups[0].entries, true, 'every snapshot is a fresh copy');
});

test('the Anthropic wire: the model id is rewritten, the effort goes with it, the key stays on the header', async t => {
  const f = await fixture(t);
  const route = f.source.routeFor(OPUS);
  const chunks = await collect(f.ctx.llm.stream(f.request(route)));
  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, 'stop');
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'Ready.'));
  const [wire] = f.anthropic.requests;
  assert.equal(wire.method, 'POST'); assert.match(wire.url, /^\/v1\/messages/);
  assert.equal(wire.body.model, 'claude-opus-5-5');
  assert.equal(wire.headers['x-api-key'], SECRET);
  assert.match(JSON.stringify(wire.body), /"effort":"xhigh"/);
  assert.equal(finish.replayState.response.provider, route.provider);
  assert.equal(finish.replayState.response.model, 'hermes-brain', 'dsh keeps the alias identity in durable state');
  assert.equal(finish.replayState.response.providerThinkingLevel, 'xhigh');
  noSecret(chunks, 'stream chunks');
  assert.deepEqual(f.openai.requests, []);
  const other = await collect(f.ctx.llm.stream(f.request(f.source.routeFor(SONNET))));
  assert.equal(finishOf(other).reason.kind, 'stop');
  assert.equal(f.anthropic.requests.at(-1).body.model, 'claude-sonnet-5-5');
});

test('the compaction sibling sends the same model without the Orchestrator effort', async t => {
  const f = await fixture(t);
  const chunks = await collect(f.ctx.llm.stream(f.request(f.source.compactRouteFor(OPUS), { purpose: 'compaction', reasoningEffort: undefined })));
  assert.equal(finishOf(chunks).reason.kind, 'stop');
  const body = f.anthropic.requests.at(-1).body;
  assert.equal(body.model, 'claude-opus-5-5');
  assert.match(JSON.stringify(body), /"effort":"low"/);
  assert.doesNotMatch(JSON.stringify(body), /xhigh/);
});

test('the OpenAI-compatible wire: the model id is rewritten and the key is the bearer token', async t => {
  const f = await fixture(t);
  const route = f.source.routeFor(LAB);
  assert.deepEqual({ ...route }, { provider: alias(LAB), model: 'hermes-brain' });
  assert.deepEqual({ ...f.source.compactRouteFor(LAB) }, { provider: alias(LAB) + '-compact', model: 'hermes-brain' });
  const chunks = await collect(f.ctx.llm.stream(f.request(route)));
  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, 'stop');
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'Ready.'));
  const [wire] = f.openai.requests;
  assert.equal(wire.method, 'POST'); assert.equal(wire.url, '/v1/chat/completions');
  assert.equal(wire.body.model, 'coder-v2');
  assert.equal(wire.headers.authorization, `Bearer ${LAB_SECRET}`);
  assert.equal(finish.replayState.response.provider, route.provider);
  assert.equal(finish.replayState.response.model, 'hermes-brain');
  assert.deepEqual(f.anthropic.requests, []);
  noSecret(chunks, 'stream chunks');
  assert.deepEqual(f.credentials.asked, ['LAB_API_KEY']);
});

test('the OpenAI-compatible reasoning wire: the effort goes out, the model id is rewritten, the key is the bearer token', async t => {
  const MAX = 'cloud:coder-max', LIST = 'cloud:coder-list', PLAIN = 'cloud:coder-plain';
  const f = await fixture(t, { content: (anthropic, openai) => `version: 1
endpoints:
  - id: lab
    label: Lab server
    protocol: openai-completions
    baseURL: ${openai}/v1
    apiKeyRef: LAB_API_KEY
    models:
      - { id: coder-max, model: coder-v2, label: Lab Coder Max, context: 131072, reasoningEffort: max }
      - { id: coder-list, model: coder-v2, label: Lab Coder List, context: 131072, reasoningEffort: high, efforts: [minimal, low, medium, high] }
      - { id: coder-plain, model: coder-v2, label: Lab Coder Plain, context: 131072 }
` });
  // A reasoning model carries the offered levels and the file's default; a model without one carries neither.
  const entries = await f.entries();
  const find = id => entries.find(entry => entry.id === id);
  assert.deepEqual([find(MAX).efforts, find(MAX).defaultEffort], [['low', 'medium', 'high', 'xhigh', 'max'], 'max']);
  assert.deepEqual([find(LIST).efforts, find(LIST).defaultEffort], [['minimal', 'low', 'medium', 'high'], 'high']);
  assert.equal('efforts' in find(PLAIN), false);
  assert.equal('defaultEffort' in find(PLAIN), false);
  // The main route carries the file's level, the compact sibling the lowest, and a non-reasoning model none.
  assert.deepEqual({ ...f.source.routeFor(MAX) }, { provider: alias(MAX), model: 'hermes-brain', reasoningEffort: 'max' });
  assert.deepEqual({ ...f.source.compactRouteFor(MAX) }, { provider: alias(MAX) + '-compact', model: 'hermes-brain', reasoningEffort: 'low' });
  assert.deepEqual({ ...f.source.compactRouteFor(LIST) }, { provider: alias(LIST) + '-compact', model: 'hermes-brain', reasoningEffort: 'minimal' });
  assert.deepEqual({ ...f.source.routeFor(PLAIN) }, { provider: alias(PLAIN), model: 'hermes-brain' });
  // An offered level yields a frozen route that carries it; an unoffered one is refused, never substituted.
  const explicit = f.source.routeFor(MAX, 'xhigh');
  assert.deepEqual({ ...explicit }, { provider: alias(MAX), model: 'hermes-brain', reasoningEffort: 'xhigh' });
  assert.ok(Object.isFrozen(explicit));
  for (const [key, level] of [[MAX, 'minimal'], [MAX, 'off'], [LIST, 'xhigh'], [PLAIN, 'high']])
    assert.throws(() => f.source.routeFor(key, level), error => error.code === 'HERMES_CATALOG_KEY' && /not offered/.test(error.message), `${key} ${level}`);
  // The wire: the file's level, the rewritten model id, the bearer key, the system role and the completion ceiling.
  const chunks = await collect(f.ctx.llm.stream(f.request(f.source.routeFor(MAX))));
  assert.equal(finishOf(chunks).reason.kind, 'stop');
  let [wire] = f.openai.requests;
  assert.equal(wire.body.model, 'coder-v2');
  assert.equal(wire.body.reasoning_effort, 'max');
  assert.equal(wire.headers.authorization, `Bearer ${LAB_SECRET}`);
  assert.equal(wire.body.messages[0].role, 'system');
  assert.equal(wire.body.messages.some(message => message.role === 'developer'), false, 'supportsDeveloperRole false keeps the system role');
  assert.equal(wire.body.max_completion_tokens, 64);
  // An explicit level travels the same wire; the compact sibling sends the lowest; a declared list is offered as declared.
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor(MAX, 'xhigh'))));
  assert.equal(f.openai.requests.at(-1).body.reasoning_effort, 'xhigh');
  await collect(f.ctx.llm.stream(f.request(f.source.compactRouteFor(MAX))));
  assert.equal(f.openai.requests.at(-1).body.reasoning_effort, 'low');
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor(LIST, 'minimal'))));
  assert.equal(f.openai.requests.at(-1).body.reasoning_effort, 'minimal');
  // A non-reasoning OpenAI-compatible model sends no reasoning_effort.
  await collect(f.ctx.llm.stream(f.request(f.source.routeFor(PLAIN))));
  assert.equal('reasoning_effort' in f.openai.requests.at(-1).body, false);
  // resolveModelInfo offers exactly the declared levels with the file's default.
  const info = key => f.ctx.llm.resolveModelInfo(alias(key), 'hermes-brain');
  const [maxInfo, listInfo, plainInfo] = await Promise.all([info(MAX), info(LIST), info(PLAIN)]);
  assert.deepEqual(maxInfo.reasoning.efforts.map(level => level.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(maxInfo.reasoning.defaultEffort, 'max');
  assert.deepEqual(listInfo.reasoning.efforts.map(level => level.id), ['minimal', 'low', 'medium', 'high']);
  assert.equal(listInfo.reasoning.defaultEffort, 'high');
  assert.equal(plainInfo.reasoning, undefined, 'a non-reasoning model is not offered an effort');
  noSecret(chunks, 'stream chunks');
});

test('an OpenAI-compatible endpoint without apiKeyRef needs no credential and is never asked for one', async t => {
  const f = await fixture(t, { keys: {} });
  const open = (await f.entries()).find(entry => entry.id === 'cloud:lab-open');
  assert.equal(open.selectable, true); assert.equal('reason' in open, false);
  const chunks = await collect(f.ctx.llm.stream(f.request(f.source.routeFor('cloud:lab-open'))));
  assert.equal(finishOf(chunks).reason.kind, 'stop');
  assert.equal(f.openai.requests[0].body.model, 'open-v1');
  assert.deepEqual(f.credentials.asked.filter(ref => ref !== 'ANTHROPIC_API_KEY' && ref !== 'LAB_API_KEY'), []);
  assert.deepEqual(f.credentials.asked, ['ANTHROPIC_API_KEY', 'LAB_API_KEY'], 'only the snapshot of the two keyed endpoints asked');
});

test('a missing credential: the entry is missing-key and not selectable, and a request is refused with no fallback', async t => {
  const f = await fixture(t, { keys: { LAB_API_KEY: LAB_SECRET } });
  const entries = await f.entries();
  assert.deepEqual(entries.filter(entry => !entry.selectable).map(entry => [entry.id, entry.reason, entry.keyRef]),
    [[OPUS, 'missing-key', 'ANTHROPIC_API_KEY'], [SONNET, 'missing-key', 'ANTHROPIC_API_KEY']]);
  assert.deepEqual(entries.filter(entry => entry.selectable).map(entry => entry.id), [LAB, 'cloud:lab-open']);
  noSecret(entries, 'entries');
  const chunks = await collect(f.ctx.llm.stream(f.request(f.source.routeFor(OPUS))));
  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'MISSING_CREDENTIAL');
  assert.match(finish.reason.failure.message, /ANTHROPIC_API_KEY/);
  assert.deepEqual(chunks.filter(chunk => chunk.type !== 'finish'), []);
  assert.deepEqual([f.anthropic.requests, f.openai.requests], [[], []], 'no request, and no other endpoint or model was tried');
  // The route is still returned: the refusal is the request's, always decided on the credential as it is now.
  assert.equal(f.source.routeFor(OPUS).provider, alias(OPUS));
  f.values.set('ANTHROPIC_API_KEY', SECRET);
  assert.equal((await f.entries()).every(entry => entry.selectable), true, 'a key added later is seen by the next snapshot, no restart');
  assert.equal(finishOf(await collect(f.ctx.llm.stream(f.request(f.source.routeFor(OPUS))))).reason.kind, 'stop');
});

test('a missing credential of an OpenAI-compatible endpoint is refused the same way', async t => {
  const f = await fixture(t, { keys: { ANTHROPIC_API_KEY: SECRET } });
  const lab = (await f.entries()).find(entry => entry.id === LAB);
  assert.deepEqual([lab.selectable, lab.reason, lab.keyRef], [false, 'missing-key', 'LAB_API_KEY']);
  const finish = finishOf(await collect(f.ctx.llm.stream(f.request(f.source.routeFor(LAB)))));
  assert.equal(finish.reason.failure.code, 'MISSING_CREDENTIAL');
  assert.match(finish.reason.failure.message, /LAB_API_KEY/);
  assert.deepEqual(f.openai.requests, []);
});

test('an unusable key is refused without echoing it; an empty one counts as missing', async t => {
  const f = await fixture(t, { keys: { ANTHROPIC_API_KEY: SECRET + '\nwith-newline', LAB_API_KEY: '' } });
  const finish = finishOf(await collect(f.ctx.llm.stream(f.request(f.source.routeFor(OPUS)))));
  assert.equal(finish.reason.kind, 'error');
  noSecret(finish, 'failure'); assert.deepEqual(f.anthropic.requests, []);
  assert.equal((await f.entries()).find(entry => entry.id === LAB).reason, 'missing-key');
});

test('without the credentials service the launch environment answers', async t => {
  class LaunchEnvironment extends Service {
    constructor(ctx, { values }) { super(ctx, 'launchEnvironment'); this.values = values; }
    get(name) { const value = this.values.get(name); return value === undefined ? undefined : { value, source: 'process' }; }
  }
  const directory = await mkdtemp(join(tmpdir(), 'endpoints-source-'));
  const anthropic = await anthropicServer();
  const ctx = new Context(); await ctx.plugin(LlmRuntime);
  const values = new Map(); await ctx.plugin(LaunchEnvironment, { values });
  const file = join(directory, 'model-endpoints.yaml');
  await write(file, (await fixtureText('endpoints-migrated.yaml')).replace('protocol: anthropic-messages', `protocol: anthropic-messages\n    baseURL: ${anthropic.url}`));
  const source = await createEndpointsSource(ctx, { file });
  t.after(async () => { source.dispose(); await ctx.fiber.dispose(); await anthropic.close(); await rm(directory, { recursive: true, force: true }); });
  const selectable = async () => (await source.snapshot()).groups[0].entries.map(entry => entry.selectable);
  assert.deepEqual(await selectable(), [false, false]);
  values.set('ANTHROPIC_API_KEY', SECRET);
  assert.deepEqual(await selectable(), [true, true]);
  assert.equal(finishOf(await collect(ctx.llm.stream({ ...source.routeFor(OPUS), messages: [text('user', 'Plan the work.')], maxTokens: 64 }))).reason.kind, 'stop');
  assert.equal(anthropic.requests[0].headers['x-api-key'], SECRET);
});

test('slots default to the Orchestrator and follow the declaration', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.entries()).map(entry => [entry.id, entry.slots]),
    [[OPUS, ['orchestrator']], [SONNET, ['orchestrator']], [LAB, ['orchestrator', 'implementer']], ['cloud:lab-open', ['orchestrator']]]);
});

test('declared facts: the window, the output reservation and the image input follow the file, else the catalog', async t => {
  const f = await fixture(t, { content: (anthropic, openai) => `version: 1
endpoints:
  - id: anthropic
    label: Anthropic API
    protocol: anthropic-messages
    baseURL: ${anthropic}
    apiKeyRef: ANTHROPIC_API_KEY
    models:
      - { id: small, model: claude-opus-5-5, label: Opus small, context: 200000, maxOutput: 16000, vision: false }
  - id: lab
    label: Lab
    protocol: openai-completions
    baseURL: ${openai}/v1
    models:
      - { id: big, model: big, label: Big, context: 131072 }
      - { id: tiny, model: tiny, label: Tiny, context: 8192, vision: true }
      - { id: capped, model: capped, label: Capped, context: 1000000, maxOutput: 4096 }
      - { id: huge, model: huge, label: Huge, context: 4000000 }
` });
  const info = key => f.ctx.llm.resolveModelInfo(alias(key), 'hermes-brain');
  const small = await info('cloud:small');
  assert.equal(small.context.contextWindow, 200000); assert.equal(small.defaultMaxTokens, 16000); assert.deepEqual(small.inputModalities, ['text']);
  assert.deepEqual([(await f.entries()).find(entry => entry.id === 'cloud:small').vision, (await f.entries()).find(entry => entry.id === 'cloud:small').context], [false, 200000]);
  const [big, tiny, capped, huge] = await Promise.all(['cloud:big', 'cloud:tiny', 'cloud:capped', 'cloud:huge'].map(info));
  assert.deepEqual([big.defaultMaxTokens, big.inputModalities], [32768, ['text']]);
  assert.deepEqual([tiny.defaultMaxTokens, tiny.inputModalities, tiny.context.contextWindow], [2048, ['text', 'image'], 8192]);
  assert.equal(capped.defaultMaxTokens, 4096);
  assert.equal(huge.defaultMaxTokens, 32768, 'the default is min(32768, context / 4)');
  assert.equal(big.reasoning, undefined, 'an OpenAI-compatible model is not offered an effort');
});

test('a changed file is picked up by a forced refresh and by nothing else', async t => {
  const f = await fixture(t);
  assert.equal((await f.entries()).length, 4);
  const before = f.source.routeFor(OPUS);
  await write(f.file, f.declaration().replace(/ {6}- \{ id: sonnet-5-5.*\n/, '').replaceAll('id: lab-open', 'id: lab-open2').replace('label: Lab Open', 'label: Lab Open 2'));
  assert.equal((await f.entries()).length, 4, 'a plain snapshot keeps what it loaded');
  assert.equal((await f.entries({ refresh: false })).length, 4);
  const after = await f.entries({ refresh: true });
  assert.deepEqual(after.map(entry => entry.id), [OPUS, LAB, 'cloud:lab-open2']);
  assert.deepEqual(f.source.routeFor(OPUS), before, 'an unchanged model keeps its provider id and effort');
  assert.throws(() => f.source.routeFor(SONNET), error => error.code === 'HERMES_CATALOG_KEY' && /model-endpoints\.yaml/.test(error.message));
  assert.throws(() => f.source.routeFor('cloud:lab-open'), { code: 'HERMES_CATALOG_KEY' });
  assert.equal(f.source.routeFor('cloud:lab-open2').provider, alias('cloud:lab-open2'));
  const providers = f.ctx.llm.listProviders().map(provider => provider.id);
  assert.equal(providers.includes(alias(SONNET)), false, 'the provider of a removed model is withdrawn');
  assert.equal(providers.includes(alias('cloud:lab-open2')), true);
  assert.equal(finishOf(await collect(f.ctx.llm.stream(f.request(f.source.routeFor('cloud:lab-open2'))))).reason.kind, 'stop');
  assert.equal(f.source.compactRouteForRoute(alias(SONNET), 'hermes-brain'), undefined);
});

test('a forced refresh of an unchanged file reads nothing and changes nothing', async t => {
  const f = await fixture(t);
  const before = [f.source.routeFor(OPUS), f.source.routeFor(LAB)];
  const first = await f.source.snapshot({ refresh: true });
  assert.deepEqual(await f.source.snapshot({ refresh: true }), first);
  assert.deepEqual([f.source.routeFor(OPUS), f.source.routeFor(LAB)], before);
  assert.equal(f.source.routeFor(OPUS), before[0]);
});

test('a change that keeps the size is seen through the modification time', async t => {
  const f = await fixture(t);
  await write(f.file, f.declaration().replace('Lab Coder', 'Lab Cod3r'));
  assert.equal((await f.entries({ refresh: true })).find(entry => entry.id === LAB).label, 'Lab Cod3r');
});

test('a broken file reports error with the place, keeps the last good routes and recovers when fixed', async t => {
  const f = await fixture(t);
  const good = await f.entries({ refresh: true });
  const route = f.source.routeFor(OPUS);
  await write(f.file, f.declaration().replace('baseURL: ' + f.openai.url + '/v1\n    apiKeyRef: LAB_API_KEY', 'apiKeyRef: LAB_API_KEY'));
  const broken = await f.source.snapshot({ refresh: true });
  assert.equal(broken.status, 'error');
  assert.equal(broken.message, 'model-endpoints.yaml enthält einen Fehler: endpoints[1].baseURL: fehlt.');
  assert.deepEqual(broken.groups[0].entries, good, 'the last good set stays listed');
  assert.equal(f.source.routeFor(OPUS), route);
  assert.equal(finishOf(await collect(f.ctx.llm.stream(f.request(route)))).reason.kind, 'stop', 'and keeps serving');
  assert.deepEqual(await f.source.snapshot({ refresh: true }), broken, 'asking again changes nothing');
  assert.equal((await f.source.snapshot()).status, 'error');
  await write(f.file, f.declaration().replace('Claude Opus 5.5 · API · xhigh', 'Claude Opus 5.5 fixed'));
  const fixed = await f.source.snapshot({ refresh: true });
  assert.equal(fixed.status, 'ok'); assert.equal('message' in fixed, false);
  assert.equal(fixed.groups[0].entries[0].label, 'Claude Opus 5.5 fixed');
});

test('a file that is not YAML reports the line and keeps the last routes', async t => {
  const f = await fixture(t);
  await write(f.file, 'version: 1\nendpoints: [\n');
  const broken = await f.source.snapshot({ refresh: true });
  assert.equal(broken.status, 'error');
  assert.match(broken.message, /^model-endpoints\.yaml enthält einen Fehler: kein gültiges YAML oder JSON \(Zeile \d+, Spalte \d+\): .+\.$/);
  assert.equal(broken.groups[0].entries.length, 4);
  assert.equal(f.source.routeFor(OPUS).provider, alias(OPUS));
});

test('a broken file keeps no message that repeats a value or a path', async t => {
  const f = await fixture(t);
  await write(f.file, f.declaration().replace('apiKeyRef: ANTHROPIC_API_KEY', `apiKeyRef: ${SECRET}`).replace('LAB_API_KEY', 'LAB_API_KEY2'));
  const broken = await f.source.snapshot({ refresh: true });
  assert.equal(broken.status, 'error');
  assert.match(broken.message, /^model-endpoints\.yaml enthält einen Fehler: endpoints\[0\]\.apiKeyRef: muss der Name einer Variable sein/);
  noSecret(broken, 'broken snapshot');
  assert.equal(JSON.stringify(broken).includes(f.directory), false);
});

test('a file broken from the start is an error with no routes, then loads when fixed', async t => {
  const f = await fixture(t, { content: await fixtureText('endpoints-broken.yaml') });
  const broken = await f.source.snapshot();
  assert.deepEqual(broken, { status: 'error', message: 'model-endpoints.yaml enthält einen Fehler: endpoints[1].models[0].context: fehlt.',
    groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: [] }] });
  assert.throws(() => f.source.routeFor(OPUS), { code: 'HERMES_CATALOG_KEY' });
  assert.deepEqual(f.ctx.llm.listProviders(), []);
  await write(f.file, f.declaration());
  assert.equal((await f.entries({ refresh: true })).length, 4);
  assert.equal(f.source.routeFor(OPUS).provider, alias(OPUS));
});

test('what the installed catalog cannot serve is an error with its place, and the last good routes stay', async t => {
  const f = await fixture(t);
  const message = async content => { await write(f.file, content); const snapshot = await f.source.snapshot({ refresh: true }); assert.equal(snapshot.status, 'error'); return snapshot.message; };
  assert.equal(await message(f.declaration().replace('model: claude-sonnet-5-5', 'model: claude-nonexistent')),
    'model-endpoints.yaml enthält einen Fehler: endpoints[0].models[1].model: ist kein anthropic-messages-Modell des installierten Katalogs.');
  assert.match(await message(f.declaration().replace('id: sonnet-5-5, model: claude-sonnet-5-5, label: Claude Sonnet 5.5 · API · xhigh, reasoningEffort: xhigh',
    'id: sonnet-5-5, model: claude-sonnet-5-5, label: Sonnet, reasoningEffort: xhigh, vision: true, maxOutput: 5000000')),
    /endpoints\[0\]\.models\[1\]\.maxOutput: darf nicht größer als das Kontextfenster sein\.$/);
  assert.match(await message(f.declaration().replace('model: claude-sonnet-5-5, label: Claude Sonnet 5.5 · API · xhigh, reasoningEffort: xhigh', 'model: claude-opus-5-5, label: Opus, reasoningEffort: minimal')),
    /endpoints\[0\]\.models\[1\]\.reasoningEffort: claude-opus-5-5 unterstützt nur /);
  assert.deepEqual((await f.entries()).map(entry => entry.id), [OPUS, SONNET, LAB, 'cloud:lab-open']);
  assert.equal(f.source.routeFor(SONNET).provider, alias(SONNET));
});

test('a file that does not exist is an empty source; one that appears is read, one that disappears empties it', async t => {
  const f = await fixture(t, { content: null });
  assert.deepEqual(await f.source.snapshot(), { status: 'ok', groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: [] }] });
  assert.deepEqual(await f.source.snapshot({ refresh: true }), { status: 'ok', groups: [{ id: 'endpoints', tier: 'candidates', order: 20, entries: [] }] });
  assert.throws(() => f.source.routeFor(OPUS), { code: 'HERMES_CATALOG_KEY' });
  assert.throws(() => f.source.compactRouteFor(OPUS), { code: 'HERMES_CATALOG_KEY' });
  assert.equal(f.source.compactRouteForRoute('anthropic', 'claude-opus-5-5'), undefined);
  assert.deepEqual(f.ctx.llm.listProviders(), []);
  await write(f.file, f.declaration());
  assert.equal((await f.entries({ refresh: true })).length, 4);
  assert.equal(f.source.routeFor(OPUS).provider, alias(OPUS));
  await rm(f.file);
  assert.deepEqual(await f.entries({ refresh: true }), []);
  assert.deepEqual(f.ctx.llm.listProviders(), []);
  assert.throws(() => f.source.routeFor(OPUS), { code: 'HERMES_CATALOG_KEY' });
  await write(f.file, await fixtureText('endpoints-empty.yaml'));
  assert.deepEqual((await f.source.snapshot({ refresh: true })).status, 'ok');
});

test('the compact lookup maps the aliases this source owns and nothing else', async t => {
  const f = await fixture(t);
  const route = f.source.routeFor(LAB), compact = f.source.compactRouteFor(LAB);
  assert.equal(f.source.compactRouteForRoute(route.provider, route.model), compact);
  assert.equal(f.source.compactRouteForRoute(compact.provider, compact.model), compact);
  assert.throws(() => f.source.compactRouteForRoute(route.provider, 'coder-v2'), { code: 'HERMES_CATALOG_KEY', message: /not registered/ });
  for (const provider of ['anthropic', 'hermesbrain', 'ninfer', alias('cloud:unknown')]) assert.equal(f.source.compactRouteForRoute(provider, 'hermes-brain'), undefined, provider);
  assert.throws(() => f.source.routeFor('role:planner'), { code: 'HERMES_CATALOG_KEY' });
});

test('snapshot rejects only when its signal aborts, and dispose withdraws every route', async t => {
  const f = await fixture(t);
  await assert.rejects(f.source.snapshot({ signal: AbortSignal.abort() }), error => error.name === 'AbortError');
  await assert.rejects(f.source.snapshot({ refresh: true, signal: AbortSignal.abort() }), error => error.name === 'AbortError');
  assert.equal(f.ctx.llm.listProviders().length, 8);
  f.source.dispose();
  assert.deepEqual(f.ctx.llm.listProviders(), []);
  await assert.rejects(f.source.snapshot(), /disposed/);
  assert.throws(() => f.source.routeFor(OPUS), /disposed/);
  assert.doesNotThrow(() => f.source.dispose());
});

test('concurrent forced refreshes of a changed file load it once and agree', async t => {
  const f = await fixture(t);
  await write(f.file, f.declaration().replace('Lab Coder', 'Lab Coder 2'));
  const [a, b, c] = await Promise.all([f.source.snapshot({ refresh: true }), f.source.snapshot({ refresh: true }), f.source.snapshot({ refresh: true })]);
  assert.deepEqual(a, b); assert.deepEqual(b, c);
  assert.equal(a.groups[0].entries.find(entry => entry.id === LAB).label, 'Lab Coder 2');
});

test('the entries and the message are what the state fixtures of the contract show', async t => {
  const labelled = (await fixtureText('endpoints-migrated.yaml')).replaceAll('· API · xhigh', '· xhigh');
  const f = await fixture(t, { content: anthropic => labelled.replace('protocol: anthropic-messages', `protocol: anthropic-messages\n    baseURL: ${anthropic}`), keys: {} });
  const missingKey = JSON.parse(await fixtureText('state-key-missing.json'));
  const fixtureGroup = missingKey.groups.find(group => group.source === 'cloud');
  const entries = await f.entries();
  // The source now adds the reasoning fields to every entry that reasons; the contract fixtures predate them and the
  // follow-up task carries them there. Compare the entries without them until then, on both sides.
  const withoutEfforts = list => list.map(({ efforts: _efforts, defaultEffort: _defaultEffort, ...entry }) => entry);
  assert.deepEqual(withoutEfforts(entries), withoutEfforts(fixtureGroup.entries));
  for (const entry of entries) entrySchema.parse(entry);
  const broken = JSON.parse(await fixtureText('state-file-broken.json')).sources.find(source => source.id === 'cloud');
  await write(f.file, await fixtureText('endpoints-broken.yaml'));
  const snapshot = await f.source.snapshot({ refresh: true });
  assert.deepEqual({ id: 'cloud', status: snapshot.status, message: snapshot.message }, broken);
  assert.deepEqual(entries.map(entry => entry.id), fixtureGroup.entries.map(entry => entry.id));
});

test('a file that cannot be read is an error that keeps the routes, and is read again when it can be', { skip: process.getuid?.() === 0 && 'root reads every file' }, async t => {
  const f = await fixture(t);
  const route = f.source.routeFor(OPUS);
  await write(f.file, f.declaration().replace('Lab Coder', 'Lab Coder 3'));
  await chmod(f.file, 0o000);
  const unreadable = await f.source.snapshot({ refresh: true });
  assert.equal(unreadable.status, 'error');
  assert.equal(unreadable.message, 'model-endpoints.yaml kann nicht gelesen werden (EACCES).');
  assert.equal(unreadable.groups[0].entries.find(entry => entry.id === LAB).label, 'Lab Coder', 'the last good set stays');
  assert.equal(f.source.routeFor(OPUS), route);
  assert.equal((await f.source.snapshot({ refresh: true })).status, 'error', 'asking again retries and says the same');
  await chmod(f.file, 0o644);
  const readable = await f.source.snapshot({ refresh: true });
  assert.equal(readable.status, 'ok');
  assert.equal(readable.groups[0].entries.find(entry => entry.id === LAB).label, 'Lab Coder 3');
});
