import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { AgentRegistry } from "@deepseek-ai/dsh-agent";
import { AgentLoop } from "@deepseek-ai/dsh-agent-loop";
import AgentDefaultModel from "@deepseek-ai/dsh-agent-default-model";
import { LlmRuntime, LlmAdapter, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionStore, sessionPlugins } from "../session-runtime.mjs";
import * as JsonlPersistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import SessionQuery from "@deepseek-ai/dsh-session-query";
import { agentPresetProjectionDefinition } from "@deepseek-ai/dsh-agent-preset-registry";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { ToolRuntime } from "@deepseek-ai/dsh-tools";
import * as NativeExecution from "@deepseek-ai/dsh-tool-registry-native";
import Subagents from "@deepseek-ai/dsh-subagent";
import WorkingDirectory from "@deepseek-ai/dsh-working-directory";
import LocalFileSystem from "@deepseek-ai/dsh-fs-local";
import * as Spawn from "@deepseek-ai/dsh-subagent-spawn-in-process";
import * as SubagentTool from "@deepseek-ai/dsh-tool-subagent";
import * as SubagentControl from "@deepseek-ai/dsh-tool-subagent-control";
import { createScope, bindScopeParent, scopeOf } from "@deepseek-ai/dsh-scope";
import * as policy from "./policy.js";

export const HEAD = "hermesbrain-swift-iq3-s-yarn-1m";
export const MODEL = "hermes-brain";
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function tool(index, name, args) {
  return [{ type: "block-start", index, blockType: "tool-call" },
    { type: "block-end", index, block: { type: "tool-call", id: "call-" + index, name, arguments: JSON.stringify(args) } }];
}

export class ScriptedModel extends LlmAdapter {
  constructor({ reasoning = true, parentProgram, workerProgram, workerDelay = 15, events = [] } = {}) {
    super(); Object.assign(this, { reasoning, parentProgram, workerProgram, workerDelay, events });
    this.requests = []; this.parentCalls = 0; this.workerActive = 0; this.workerPeak = 0;
  }
  async resolveModel(provider, model) {
    return { provider, id: model, name: provider, context: { contextWindow: provider === HEAD ? 1048576 : 262144 },
      defaultMaxTokens: provider === HEAD ? 100000 : 32768,
      ...(this.reasoning ? { reasoning: { efforts: [{ id: ["ninfer", "coder"].includes(provider) ? "medium" : "xhigh", name: "Native default" }],
        defaultEffort: ["ninfer", "coder"].includes(provider) ? "medium" : "xhigh" } } : {}) };
  }
  async *stream(options) {
    this.requests.push(options);
    const worker = ["ninfer", "coder"].includes(options.provider);
    if (worker) {
      this.workerActive++; this.workerPeak = Math.max(this.workerPeak, this.workerActive);
      this.events.push("worker:start");
    } else this.events.push("parent:request");
    try {
      const calls = worker ? await this.workerProgram?.(options, this) : await this.parentProgram?.(++this.parentCalls, options, this);
      if (worker) await delay(this.workerDelay);
      if (calls?.length) {
        for (const [index, call] of calls.entries()) for (const event of tool(index, call.name, call.arguments)) yield event;
        yield { type: "finish", reason: { kind: "tool-calls" } };
      } else {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: "DONE" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "DONE" } };
        yield { type: "finish", reason: { kind: "stop" } };
      }
    } finally {
      if (worker) { this.workerActive--; this.events.push("worker:end"); }
    }
  }
}

export const twoChildren = count => count === 1 ? [0, 1].map(() => ({ name: "subagent",
  arguments: { description: "Fixture memory task", prompt: "Return DONE. No tools." } })) : [];

export async function fixture({ worker = "ninfer", pin = true, serialPlugin, serialConfig = {}, includeSubagent = true,
  reasoning = true, reasoningEffort, parentProgram = twoChildren, workerProgram, workerDelay, cleanupDelay = 5,
  policyBeforeTools = false, toolFilter } = {}) {
  const root = await mkdtemp(join(tmpdir(), "dsh-delegation-fixture-"));
  const ctx = new Context(), events = [], handles = [];
  const adapter = new ScriptedModel({ reasoning, parentProgram, workerProgram, workerDelay, events });
  for (const Plugin of [...sessionPlugins, LlmRuntime, SessionStore]) await ctx.plugin(Plugin);
  await ctx.plugin(JsonlPersistence, { root: join(root, "sessions"), compression: "none" });
  await ctx.plugin(SessionQuery);
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
  await ctx.plugin(ToolRuntime); await ctx.plugin(NativeExecution);
  await ctx.plugin(AgentRegistry); await ctx.plugin(AgentLoop);
  await ctx.plugin(AgentDefaultModel, { provider: "baseline", model: MODEL });
  await ctx.plugin(LocalFileSystem, { cwd: root });
  await ctx.plugin(WorkingDirectory, { defaultDirectory: root });
  // Newer DSH versions supply the prompt entry in a separate plugin.
  const directoryContext = await import('@deepseek-ai/dsh-working-directory-context').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("package '@deepseek-ai/dsh-working-directory-context'")) throw error;
  });
  if (directoryContext) await ctx.plugin(directoryContext);
  await ctx.plugin(Subagents); await ctx.plugin(Spawn); await ctx.plugin(SubagentControl);
  ctx.llm.registerAdapter(["baseline", HEAD, "ninfer", "coder"], adapter);
  ctx.on("agent/created", ({ agent }) => {
    if (agent.session.header.origin !== "subagent") return;
    agent.ctx.effect(() => async () => { await delay(cleanupDelay); events.push("child:cleanup"); });
  });
  const preset = createScope(ctx, {});
  let policyFiber, serialFiber;
  const mountPolicies = async () => {
    if (pin) policyFiber = await preset.ctx.plugin(policy, { provider: HEAD, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) });
    if (serialPlugin) serialFiber = await preset.ctx.plugin(serialPlugin, serialConfig);
  };
  if (policyBeforeTools) await mountPolicies();
  if (includeSubagent) {
    if (toolFilter) {
      await ctx.sessionProjections.register(agentPresetProjectionDefinition);
      ctx.provide("agentPresets", {
        async mount(childCtx, id) {
          if (id !== "fixture-child") throw new Error("Unexpected child preset " + id);
          childCtx.tools.restrict(toolFilter);
        },
      });
    }
    const delegation = { provider: "spawn", toolName: "subagent", modelSelectionSettings: false, maxDepth: 1,
      agentOptions: { provider: worker, model: MODEL }, ...(toolFilter === undefined ? {} : { agentPreset: "fixture-child" }) };
    await ctx.plugin(SubagentTool, delegation);
    await preset.ctx.plugin(SubagentTool, delegation);
  }
  if (!policyBeforeTools) await mountPolicies();
  await ctx.fiber.await();
  async function agent(id, options = {}, meta = {}, belongs = true) {
    const handle = await ctx.agents.create({ sessionId: id, meta, agentOptions: { provider: "baseline", model: MODEL, ...options },
      setup(agentCtx) { if (belongs) bindScopeParent(scopeOf(agentCtx), scopeOf(preset.ctx)); } });
    handles.push(handle); return handle.agent;
  }
  return { ctx, preset, policyFiber, serialFiber, adapter, agent, events, root, handles, async dispose() {
    await ctx.subagents.drainDescendants(handles.map(handle => handle.agent).filter(agent => agent.session.header.origin !== "subagent"));
    for (const handle of handles.reverse()) await handle.dispose();
    await preset.dispose(); await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true });
  } };
}

export async function settle(ctx, agent) {
  for (;;) {
    await agent.whenIdle();
    const seq = agent.session.seq;
    if (agent.session.header.origin !== "subagent") await ctx.subagents.waitForTreeWork(agent);
    await agent.whenIdle();
    if (agent.status === "idle" && agent.session.seq === seq) return;
  }
}

export function prompt(ctx, agent, text = "Delegate two memory-only tasks, then finish.") {
  agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
  return settle(ctx, agent);
}

export async function execute(ctx, agent, name = "subagent", args = { description: "Fixture memory task", prompt: "Return DONE. No tools." }, signal = new AbortController().signal) {
  const calls = [{ type: "tool-call", id: "fixture-call", name, arguments: JSON.stringify(args) }];
  const batch = await ctx.tools.execute({ calls, agent, signal });
  return batch.results[0].result;
}
