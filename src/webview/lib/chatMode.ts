import type { Agent } from "../types";

/**
 * Plan / Agent mode resolution for the composer toggle.
 *
 * The v2 server identifies agents by a lowercase id ("build", "main",
 * "plan") while `name` is the display name ("Build", "Plan"). Session.agent,
 * the persisted per-session overrides, and the agent-switch API all carry
 * either form, so every comparison here normalizes through agentKey().
 */
export type ChatMode = "plan" | "agent";

export const agentKey = (agent: Agent | string | null | undefined): string => {
  if (!agent) return "";
  if (typeof agent === "string") return agent.toLowerCase();
  return (agent.id ?? agent.name ?? "").toLowerCase();
};

export const isPlanAgent = (agent: Agent | string | null | undefined): boolean =>
  agentKey(agent) === "plan";

export const isBuildAgent = (agent: Agent | string | null | undefined): boolean => {
  const key = agentKey(agent);
  return key === "build" || key === "main";
};

/** Everything that is not the plan agent counts as Agent mode. */
export const resolveMode = (agent: Agent | string | null | undefined): ChatMode =>
  isPlanAgent(agent) ? "plan" : "agent";

/**
 * Display name of a custom agent (neither Plan nor the build agent) so the
 * toggle can show what is actually running; null for plan/build/unknown.
 */
export const customAgentName = (
  agent: Agent | string | null | undefined,
  agents: Agent[]
): string | null => {
  const key = agentKey(agent);
  if (!key || isPlanAgent(key) || isBuildAgent(key)) return null;
  const record =
    typeof agent === "string"
      ? agents.find((a) => a.name === agent || a.id === agent)
      : agent;
  return record?.name ?? (typeof agent === "string" ? agent : null);
};

/** The agent a mode switch should move the session to. */
export const findModeTarget = (mode: ChatMode, agents: Agent[]): Agent | undefined =>
  mode === "plan"
    ? agents.find((a) => agentKey(a) === "plan")
    : agents.find((a) => ["build", "main"].includes(agentKey(a)));