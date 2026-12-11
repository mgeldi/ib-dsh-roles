import z from "@deepseek-ai/schemastery";
import { scopeChainOf, scopeOf } from "@deepseek-ai/dsh-scope";
import { delegationDepthOf } from "@deepseek-ai/dsh-subagent";

export const name = "strata-model-preset";
export const inject = ["agents", "systemPrompt"];
export const Config = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).default("hermes-brain"),
  reasoningEffort: z.string().min(1).default(undefined),
});

/** Pin only this preset's parent; native child options remain authoritative. */
export function apply(ctx, config) {
  const composition = scopeOf(ctx);
  if (composition === undefined) throw new Error("strata-model-preset requires a scoped agent preset");
  const installed = new Map();
  const install = (agent) => {
    if (installed.has(agent) || !scopeChainOf(scopeOf(agent.ctx)).includes(composition)) return;
    if (delegationDepthOf(agent) > 0 || agent.session.header.origin === "subagent") return;
    const previous = agent.model.current();
    const selected = { provider: config.provider, model: config.model,
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }) };
    agent.model.select(selected);
    installed.set(agent, { previous, selected });
  };
  const remove = (agent, restore = true) => {
    const state = installed.get(agent);
    if (!state) return;
    installed.delete(agent);
    const current = agent.model.current();
    if (restore && state.previous && current?.provider === state.selected.provider
      && current?.model === state.selected.model && current?.reasoningEffort === state.selected.reasoningEffort)
      agent.model.select(state.previous);
  };
  ctx.on("agent/created", ({ agent }) => { install(agent); });
  ctx.on("agent/disposed", ({ agent }) => { remove(agent, false); });
  ctx.effect(() => () => { for (const agent of installed.keys()) remove(agent); });
  for (const agent of ctx.agents.list()) install(agent);
}
