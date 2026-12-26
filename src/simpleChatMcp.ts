/**
 * simpleChatMcp — MCP server discovery and a minimal stdio JSON-RPC client
 * for the OpenCode-Lite chat.
 *
 * The extension host enumerates the MCP servers other extensions contribute
 * (`contributes.mcpServerDefinitionProviders`) so the gear menu can offer them
 * per conversation. When a conversation enables a server, the service's
 * `mcp_call` tool routes through {@link createMcpCaller}, which resolves the
 * server's stdio definition and speaks just enough of the protocol
 * (initialize → notifications/initialized → tools/call) to invoke one tool
 * and return its result.
 */

import * as vscode from "vscode";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";

export interface McpServerInfo {
  id: string;
  label: string;
  tools: string[];
}

export interface McpServerDefinition {
  id: string;
  label: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

interface ContributedProvider {
  id: string;
  label: string;
  provider: vscode.McpServerDefinitionProvider<vscode.McpServerDefinition>;
}

/** A provider that yields nothing, used when an extension exposes no instance. */
const EMPTY_PROVIDER: vscode.McpServerDefinitionProvider<vscode.McpServerDefinition> = {
  provideMcpServerDefinitions: async () => [],
  resolveMcpServerDefinition: async (definition: vscode.McpServerDefinition) => definition,
};

/**
 * Enumerate MCP servers contributed by installed extensions, pairing each
 * contribution id with the provider instance that resolves its definitions.
 */
export function collectMcpProviders(): ContributedProvider[] {
  const out: ContributedProvider[] = [];
  for (const extension of vscode.extensions.all) {
    const contributions = (extension.packageJSON?.contributes ?? {}) as {
      mcpServerDefinitionProviders?: Array<{ id: string; label?: string }>;
    };
    for (const contribution of contributions.mcpServerDefinitionProviders ?? []) {
      const provider = (extension.exports as { mcpServerDefinitionProviders?: Record<string, vscode.McpServerDefinitionProvider<vscode.McpServerDefinition>> })
        ?.mcpServerDefinitionProviders?.[contribution.id];
      out.push({
        id: contribution.id,
        label: contribution.label ?? contribution.id,
        provider: provider ?? EMPTY_PROVIDER,
      });
    }
  }
  return out;
}

/**
 * Resolve every contributed MCP server into gear-menu entries. Tool lists stay
 * empty until a call resolves the definition; the gear only needs id + label.
 */
export async function listMcpServers(): Promise<McpServerInfo[]> {
  const servers: McpServerInfo[] = [];
  const seen = new Set<string>();
  for (const contribution of collectMcpProviders()) {
    if (seen.has(contribution.id)) continue;
    seen.add(contribution.id);
    servers.push({ id: contribution.id, label: contribution.label, tools: [] });
  }
  return servers;
}

/** Resolve the stdio definition for a contributed server id. */
export async function resolveMcpDefinition(id: string): Promise<McpServerDefinition | undefined> {
  for (const contribution of collectMcpProviders()) {
    if (contribution.id !== id) continue;
    const definitions = await contribution.provider.provideMcpServerDefinitions(
      new vscode.CancellationTokenSource().token,
    );
    const first = definitions?.[0];
    if (!first) return undefined;
    const stdio = first as vscode.McpStdioServerDefinition;
    const command = stdio.command || process.execPath;
    const args = stdio.args ?? [];
    // Extensions that ship a prebuilt stdio bundle launch it with the host
    // executable; contributions that already name a real command are used as-is.
    const resolvedCommand =
      command === process.execPath && args.length === 0 ? process.execPath : command;
    return {
      id,
      label: contribution.label,
      command: resolvedCommand,
      args,
      env: stdio.env as Record<string, string> | undefined,
    };
  }
  return undefined;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Spawn an MCP server over stdio, run one tools/call, and return the text
 * result. Each call gets a fresh process: servers here are short-lived stdio
 * tools, and a fresh process keeps the caller stateless and crash-isolated.
 */
export async function callMcpTool(
  definition: McpServerDefinition,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<unknown> {
  const child: ChildProcessWithoutNullStreams = spawn(definition.command, definition.args, {
    cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    env: { ...process.env, ...(definition.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buffer = "";
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  const send = (message: JsonRpcMessage) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: "2.0", id, method, params });
    });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue;
      }
      if (typeof message.id === "number" && pending.has(message.id)) {
        const entry = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result);
      }
    }
  });

  const timer = setTimeout(() => {
    child.kill();
  }, timeoutMs);

  try {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "opencode-lite", version: "1.0.0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    const result = await request("tools/call", { name: tool, arguments: args });
    return result;
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
  }
}