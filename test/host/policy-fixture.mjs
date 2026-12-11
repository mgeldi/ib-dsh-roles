// The native runtime of the policy, compaction and delegation tests: a real agent loop, session store and
// subagent spawn from the installed dsh (the sibling package's native-fixture), the plugin's policy mounted in an
// agent preset's scope, and a stand-in for the `hermesRoles` service the policy asks for its saved pairs and routes.
import { Service } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import { fixture as nativeFixture, HEAD, MODEL } from '../strata-models/native-fixture.mjs';
import * as delegation from '../../runtime/serial-delegation.js';
import * as RolePolicy from '../../policy.js';

export * from '../strata-models/native-fixture.mjs';

// What the profile's own delegation row carries. dsh 0.2.2 no longer takes `toolFilter`: the tools a child may
// use belong to the agent preset the policy selects (`hermes-roles-implementer`).
export const LEGACY = { provider: 'spawn', toolName: 'subagent', modelSelectionSettings: false,
  maxDepth: 1, agentOptions: { provider: 'ninfer', model: MODEL } };

/** `ctx.tools.execute` of dsh 0.2.2: one call, the settled outcome `{ isError, value | error }`. */
export async function execute(ctx, agent, name = 'subagent', args = { description: 'Fixture memory task', prompt: 'Return DONE. No tools.' },
  signal = new AbortController().signal) {
  const { results } = await ctx.tools.execute({ calls: [{ id: 'call-1', name, arguments: JSON.stringify(args) }], agent, signal });
  return results[0].result;
}

/** The saved pairs and the routes by key; `refresh` only counts, `onRefresh` lets a test change what the next call sees. */
class Roles extends Service {
  constructor(ctx, { records, defaults }) {
    super(ctx, 'hermesRoles'); this.records = records; this.defaults = defaults; this.ensureCalls = [];
    this.modes = new Map(); this.nativeChoices = new Map(); this.refreshCalls = 0;
  }
  async refresh() { this.refreshCalls++; await this.onRefresh?.(); }
  isRoleModeFor(agent) { return this.modes.get(agent.id) ?? true; }
  nativeSelectionFor(agent) { return this.nativeChoices.get(agent.id); }
  async ensureForAgent(agent, source) {
    this.ensureCalls.push([agent.id, source]);
    const existing = this.records.get(agent.id); if (existing) return existing;
    if (source === 'startup' && agent.session.firstLiveSeq === 0 && !agent.session.header.isSeeded && !agent.session.header.parentSession && this.defaults) {
      const record = { pair: { ...this.defaults }, revision: 1 }; this.records.set(agent.id, record); return record;
    }
  }
  recordFor(agent) { return this.records.get(agent.id); }
  routeFor(key) {
    const provider = { swift: HEAD, ninfer: 'ninfer', coder: 'coder', baseline: 'baseline' }[key];
    if (!provider) throw new Error('Unknown fixture catalog key: ' + key);
    return Object.freeze({ provider, model: MODEL });
  }
}

// Methods the policy and the compaction call on the service; `makeRoles(ctx)` supplies them from a real host.
const SERVICE_METHODS = ['refresh', 'isRoleModeFor', 'nativeSelectionFor', 'ensureForAgent', 'recordFor', 'routeFor', 'compactRouteFor', 'compactRouteForRoute'];

export async function fixture({ records = new Map(), defaults, mount = true, legacyDelegation = LEGACY, roles = Roles, makeRoles, presets = true, ...options } = {}) {
  const f = await nativeFixture({ includeSubagent: false, parentProgram: () => [], serialPlugin: delegation, ...options });
  // The Implementer is a child that selects an agent preset: dsh asks the `agentPresets` service to mount it and reads
  // the `agentPreset` projection to continue the child later. The fixture mounts nothing and only records the names
  // (`presets: false` leaves the service to a test that registers the real registry).
  const mounted = [];
  if (presets) {
    f.ctx.provide('agentPresets', { mount: async (_child, id) => { mounted.push(id); }, composeFrom() {}, composedPreset() { return undefined; } });
    await f.ctx.sessionProjections.register(agentPresetProjectionDefinition);
  }
  if (makeRoles) {
    const implementation = await makeRoles(f.ctx);
    class Delegating extends Service {
      constructor(ctx) { super(ctx, 'hermesRoles'); for (const name of SERVICE_METHODS) this[name] = (...args) => implementation[name](...args); }
    }
    await f.ctx.plugin(Delegating);
  } else await f.ctx.plugin(roles, { records, defaults });
  for (const name of ['read', 'write', 'edit', 'subagent_codex', 'subagent_fork', 'subagent_claude_code', 'workflow', 'ralph']) {
    f.ctx.tools.register(defineTool({ name, description: 'Fixture capability', parameters: {},
      output: { schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false },
        render: () => [{ type: 'text', text: 'OK' }] }, async execute() { return { ok: true }; } }));
  }
  let roleFiber;
  const mountPolicy = async () => { roleFiber = await f.preset.ctx.plugin(RolePolicy, { legacyDelegation }); await roleFiber.await(); return roleFiber; };
  if (mount) await mountPolicy();
  return { ...f, records, mounted, mountPolicy, roles: f.ctx.hermesRoles, get roleFiber() { return roleFiber; },
    async choose(agent, pair) {
      const previous = records.get(agent.id);
      records.set(agent.id, Object.freeze({ pair: Object.freeze({ ...pair }), revision: (previous?.revision ?? 0) + 1 }));
      await f.ctx.parallel('hermes-roles/changed', agent.id);
    },
  };
}
