import z from "@deepseek-ai/schemastery";
import { scopeChainOf, scopeOf } from "@deepseek-ai/dsh-scope";
import { delegationDepthOf } from "@deepseek-ai/dsh-subagent";

export const name = "serial-managed-delegation";
export const inject = ["agents", "tools", "subagents", "systemPrompt"];
export const Config = z.object({
  delegationTools: z.array(z.string().min(1)).default(["subagent"]),
  roleOnly: z.boolean().default(false),
});

/** Join without taking ownership of accepted work or retaining abort listeners. */
async function cancellable(operation, signal) {
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Delegation wait cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([operation, aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

/** One scoped FIFO orders admissions and requests for this exact live root. */
async function admitted(ctx, parent, state, signal, next) {
  const control = AbortSignal.any([signal, state.lifetime.signal]);
  const previous = state.tail;
  let release;
  const slot = new Promise(resolve => { release = resolve; });
  // Cancelled queued slots still follow their predecessor, never skipping it.
  state.tail = previous.then(() => slot);
  try {
    await cancellable(previous, control);
    control.throwIfAborted();
    await cancellable(ctx.subagents.waitForTreeWork(parent), control);
    control.throwIfAborted();
    return await next();
  } finally { release(); }
}

/**
 * Gate the preset's roots, leaving child routing, messages, notices and teardown
 * with alpha.2's activation manager. No tool definitions or services are replaced.
 */
export function apply(ctx, config) {
  const composition = scopeOf(ctx);
  if (composition === undefined) throw new Error("serial-managed-delegation requires a scoped agent preset");
  const names = new Set(config.delegationTools ?? ["subagent"]);
  const enabledFor = (agent) => {
    if (config.roleOnly !== true) return true;
    const roles = ctx.get("hermesRoles");
    return roles !== undefined && roles.recordFor(agent) !== undefined && roles.isRoleModeFor(agent);
  };
  const installed = new Map();
  const install = (agent) => {
    if (installed.has(agent) || !scopeChainOf(scopeOf(agent.ctx)).includes(composition)) return;
    if (delegationDepthOf(agent) > 0 || agent.session.header.origin === "subagent"
        || (agent.session.header.parentSession !== undefined && agent.session.header.isSeeded !== true)) return;
    const state = { tail: Promise.resolve(), lifetime: new AbortController(), disposers: [] };
    try {
      state.disposers.push(agent.ctx.on("tools/execute", (exec, next) => {
        if (exec.agent !== agent || !enabledFor(agent) || (!names.has(exec.name) && exec.name !== "send_message")) return next();
        // Root follow-ups can cold-resume an already disposed child; they are
        // admissions too. Children sending reports to their parent bypass us.
        return admitted(ctx, agent, state, exec.signal, next);
      }, { prepend: true }));
      state.disposers.push(agent.ctx.on("agent/request", (payload, next) => enabledFor(agent)
        ? admitted(ctx, agent, state, payload.signal, next) : next(), { prepend: true }));
      state.disposers.push(agent.ctx.systemPrompt.section({
        name: "serial-managed-delegation",
        order: agent.ctx.systemPrompt.getSectionOrder("TOOL_SUBAGENT") + 1,
        text: () => enabledFor(agent) ? "Delegation on this preset is serial per parent: one active child finishes and releases its resources before another starts or the parent makes its next model request. Native delegation returns a child id; the runtime delivers its completion notice. Use send_message to continue a child and interrupt_agent to interrupt it. Children may send reports to their parent. For isolated edits, use create_worktree only when a committed baseline is suitable: uncommitted source changes are not copied. Start the child from the intended working directory, preserve existing sandbox grants, and retain worktrees until reviewed cleanup is authorized." : "",
      }));
      installed.set(agent, state);
    } catch (error) {
      state.lifetime.abort(error);
      for (const dispose of state.disposers.reverse()) dispose();
      throw error;
    }
  };
  const remove = (agent) => {
    const state = installed.get(agent);
    if (state === undefined) return;
    state.lifetime.abort(new Error("Serial delegation scope disposed"));
    for (const dispose of state.disposers.reverse()) dispose();
    installed.delete(agent);
  };
  ctx.on("agent/created", ({ agent }) => { install(agent); });
  ctx.on("agent/disposed", ({ agent }) => { remove(agent); });
  ctx.effect(() => () => { for (const agent of installed.keys()) remove(agent); });
  for (const agent of ctx.agents.list()) install(agent);
}
