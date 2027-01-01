import { describe, expect, it } from "vitest";
import {
  agentKey,
  customAgentName,
  findModeTarget,
  isBuildAgent,
  isPlanAgent,
  resolveMode,
} from "../../src/webview/lib/chatMode";
import type { Agent } from "../../src/webview/types";

const agents: Agent[] = [
  { name: "Build", id: "build", mode: "primary", builtIn: true },
  { name: "Plan", id: "plan", mode: "primary", builtIn: true },
  { name: "Todoer", id: "todoer", mode: "primary" },
];

describe("chatMode agent key normalization", () => {
  it("normalizes ids, names, and raw strings case-insensitively", () => {
    expect(agentKey(agents[0])).toBe("build");
    expect(agentKey(agents[1])).toBe("plan");
    expect(agentKey("Build")).toBe("build");
    expect(agentKey("PLAN")).toBe("plan");
    expect(agentKey(null)).toBe("");
    expect(agentKey(undefined)).toBe("");
  });

  it("recognizes the plan and build agents by id or display name", () => {
    expect(isPlanAgent("plan")).toBe(true);
    expect(isPlanAgent({ name: "Plan", mode: "primary" })).toBe(true);
    expect(isPlanAgent("build")).toBe(false);
    expect(isBuildAgent("build")).toBe(true);
    expect(isBuildAgent("main")).toBe(true);
    expect(isBuildAgent({ name: "Build", id: "build", mode: "primary" })).toBe(true);
    expect(isBuildAgent("todoer")).toBe(false);
  });
});

describe("chatMode resolveMode", () => {
  it("maps the plan agent to plan mode", () => {
    expect(resolveMode("plan")).toBe("plan");
    expect(resolveMode(agents[1])).toBe("plan");
  });

  it("maps build, main, custom agents, and nothing to agent mode", () => {
    expect(resolveMode("build")).toBe("agent");
    expect(resolveMode("main")).toBe("agent");
    expect(resolveMode("todoer")).toBe("agent");
    expect(resolveMode(null)).toBe("agent");
    expect(resolveMode(undefined)).toBe("agent");
  });
});

describe("chatMode customAgentName", () => {
  it("returns the display name for a custom agent found in the agent list", () => {
    expect(customAgentName("todoer", agents)).toBe("Todoer");
    expect(customAgentName({ name: "Todoer", id: "todoer", mode: "primary" }, agents)).toBe("Todoer");
  });

  it("falls back to the raw string when the agent is unknown to the list", () => {
    expect(customAgentName("ghost", agents)).toBe("ghost");
  });

  it("returns null for plan, build, main, and empty agents", () => {
    expect(customAgentName("plan", agents)).toBeNull();
    expect(customAgentName("build", agents)).toBeNull();
    expect(customAgentName("main", agents)).toBeNull();
    expect(customAgentName(null, agents)).toBeNull();
    expect(customAgentName(undefined, agents)).toBeNull();
  });
});

describe("chatMode findModeTarget", () => {
  it("finds the plan agent for plan mode", () => {
    expect(findModeTarget("plan", agents)?.id).toBe("plan");
  });

  it("finds the build agent for agent mode", () => {
    expect(findModeTarget("agent", agents)?.id).toBe("build");
  });

  it("accepts a main-only server for agent mode", () => {
    const mainOnly: Agent[] = [{ name: "Main", id: "main", mode: "primary", builtIn: true }];
    expect(findModeTarget("agent", mainOnly)?.id).toBe("main");
  });

  it("returns undefined when the mode's agent is missing", () => {
    const onlyCustom: Agent[] = [{ name: "Todoer", id: "todoer", mode: "primary" }];
    expect(findModeTarget("plan", onlyCustom)).toBeUndefined();
    expect(findModeTarget("agent", onlyCustom)).toBeUndefined();
  });
});