// Install the bundle in a fresh DSH Web profile. IB is a local HTTP fixture.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const bundle = process.argv[2];
if (!bundle) throw new Error('Usage: node test/public/wiring-smoke.mjs <packed-plugin.tgz or github:owner/repo#tag>');
const installSpec = bundle.startsWith('github:') ? bundle : resolve(bundle);
const dsh = process.env.DSH_BIN ?? 'dsh';
const root = await mkdtemp(join(tmpdir(), 'ib-dsh-smoke-'));
const socketPath = join(root, 'ib.sock');
const env = { PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, 'dsh'), INFERENCE_BRAIN_SOCKET: socketPath,
  HERMESBRAIN_API_KEY: 'synthetic-fixture-key' };
const available = { context: 16384, available: true, artifact_available: true, availability: 'available' };
const CONTROL = {
  '/status': { model: 'fixture-model', startup: { state: 'ready' } },
  '/models': { models: [
    { key: 'fixture-model', display_name: 'Fixture Model', ...available },
    { key: 'fixture-worker', display_name: 'Fixture Worker', ...available },
  ], roles: { dev: { model: 'fixture-model' } } },
};
const switches = [];
const server = http.createServer(async (request, response) => {
  let data = request.method === 'GET' ? CONTROL[request.url] : undefined;
  if (request.method === 'POST' && request.url === '/switch') {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const { model } = JSON.parse(raw);
    switches.push(model);
    CONTROL['/status'].model = model;
    data = { ok: true };
  }
  response.writeHead(data ? 200 : 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify(data ?? {}));
});
const requests = [];
const gateway = http.createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404);
    response.end();
    return;
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (delta, finishReason = null) => response.write('data: ' + JSON.stringify({
    id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }) + '\n\n');
  if (requests.length === 2) {
    emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'fixture-subagent', type: 'function',
      function: { name: 'subagent', arguments: JSON.stringify({ description: 'Finish fixture task', prompt: 'Return done.' }) } }] });
    emit({}, 'tool_calls');
  } else {
    emit({ role: 'assistant', content: 'Fixture response.' });
    emit({}, 'stop');
  }
  response.end('data: [DONE]\n\n');
});
const script = `export const name = 'ib-stock-wiring-check';
export const inject = ['agentPresets', 'hermesRoles', 'llm', 'sessionController', 'agents', 'subagents'];
export function apply(ctx) {
  setTimeout(async () => {
    try {
      const presets = await Promise.all(['standard', 'hermes-roles-implementer'].map(id => ctx.agentPresets.resolve(id)));
      const models = await ctx.llm.listModels('hermesbrain');
      const state = await ctx.hermesRoles.get({});
      const { sessionId } = await ctx.sessionController.create({ agentPreset: 'standard', cwd: process.env.HOME });
      await ctx.sessionController.selectModel({ sessionId, provider: 'hermesbrain', model: 'hermes-brain' });
      const pair = { orchestrator: 'role:dev', implementer: null };
      await ctx.hermesRoles.set({ sessionId, pair });
      const prompt = async (requestId, text) => {
        await ctx.sessionController.prompt({ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(5000));
        const agent = ctx.agents.get(sessionId);
        for (;;) {
          await agent.whenIdle();
          const seq = agent.session.seq;
          await ctx.subagents.waitForTreeWork(agent);
          await agent.whenIdle();
          if (agent.session.seq === seq) break;
        }
      };
      await prompt('test-one', 'First fixture turn.');
      const saved = await ctx.hermesRoles.set({ sessionId, pair: { ...pair, implementer: 'fixture-worker' } });
      await prompt('test-two', 'Second fixture turn.');
      console.log('IB_STOCK_CHECK ' + JSON.stringify({ presets, models, groups: state.groups, saved: saved.pair }));
    } catch (error) {
      console.log('IB_STOCK_CHECK ' + JSON.stringify({ error: String(error) }));
    }
  }, 0);
}
`;

async function checkBoot(patch) {
  const child = spawn(dsh, ['--profile', 'web', '--patch', patch, '--no-open', '--host', '127.0.0.1', '--port', '0'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let output = '';
  child.stderr.on('data', chunk => { output += chunk; });
  const timeout = setTimeout(() => child.kill('SIGTERM'), 20000);
  try {
    for await (const chunk of child.stdout) {
      output += chunk;
      const record = output.match(/^IB_STOCK_CHECK (.+)$/m);
      if (record && /^dsh web:/m.test(output)) return JSON.parse(record[1]);
    }
    // The Web server emits its one-time local access token in the URL.
    throw new Error(`DSH fixture did not become ready:\n${output.replace(/([?&]token=)[^\s&]+/g, '$1[redacted]')}`);
  } finally {
    clearTimeout(timeout);
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 4000);
    await closed;
    clearTimeout(kill);
  }
}

try {
  await once(server.listen(socketPath), 'listening');
  await once(gateway.listen(0, '127.0.0.1'), 'listening');
  CONTROL['/gateway'] = { listening: true, address: '127.0.0.1', port: gateway.address().port };
  const command = promisify(execFile);
  const run = args => command(dsh, args, { env, timeout: 30000 });
  await run(['--profile', 'web', '--dump-config']);
  await run(['plugin', '--profile', 'web', 'add', installSpec, '--ignore-scripts']);
  const { stdout } = await run(['--profile', 'web', '--dump-config']);
  assert.match(stdout, /name: ib-dsh-roles\/routing/);
  assert.match(stdout, /name: ib-dsh-roles\/policy/);
  const patch = join(root, 'probe.yml');
  await writeFile(join(root, 'probe.mjs'), script);
  await writeFile(patch, '- id: session-title-llm\n  disabled: true\n- insert:\n    - id: ib-stock-wiring-check\n      name: ./probe.mjs\n');
  const state = await checkBoot(patch);
  assert.equal(state.error, undefined);
  assert.deepEqual(state.presets, [{ id: 'standard' }, { id: 'hermes-roles-implementer' }]);
  assert.ok(state.models.some(model => model.id === 'hermes-brain' && model.name === 'Inference Brain'));
  assert.ok(state.groups.find(group => group.id === 'ib-roles').entries.some(role => role.id === 'role:dev'));
  assert.deepEqual(state.saved, { orchestrator: 'role:dev', implementer: 'fixture-worker' });
  assert.deepEqual(requests.slice(0, 3).map(request => request.model), ['dev', 'dev', 'fixture-worker']);
  assert.equal(switches[0], 'fixture-worker');
  const toolNames = request => (request.tools ?? []).map(tool => tool.function.name);
  assert.equal(toolNames(requests[0]).includes('subagent'), false);
  assert.equal(toolNames(requests[1]).includes('subagent'), true);
  assert.equal(requests[1].messages.filter(message => message.role === 'system').length, 1);
  assert.match(JSON.stringify(requests[1].messages), /First fixture turn\./);
  console.log('Fresh DSH Web profile installed and booted; IB discovery, mid-conversation role change and synthetic Implementer delegation passed.');
} finally {
  if (server.listening) await new Promise(resolve => server.close(resolve));
  if (gateway.listening) await new Promise(resolve => gateway.close(resolve));
  await rm(root, { recursive: true, force: true });
}
