import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { askInputSchema, cleanupAbandonedRequests, createRequest, deleteExchange, validateResponse, waitForResponse } from "./mcp-storage";

const server = new McpServer({ name: "opencode", version: "0.1.0" });
const active = new Set<Promise<unknown>>();

server.registerTool(
  "opencode_ask",
  {
    description: "Ask a question through the OpenCode extension and wait for a response, cancellation, or quit. By default, one option may be selected and one custom answer may be added; set multiple for multiple options or custom to false to disallow custom answers.",
    inputSchema: askInputSchema
  },
  (input, { signal }) => {
    const operation = (async () => {
      let request: Awaited<ReturnType<typeof createRequest>> | undefined;
      try {
        signal.throwIfAborted();
        request = await createRequest(input);
        console.error(`[opencode_ask] created request ${request.id} for ${request.workspace}`);
        const response = await waitForResponse(request.workspace, request.id, signal);
        console.error(`[opencode_ask] request ${request.id} resolved: ${response.decision}`);
        validateResponse(response, request.question);
        return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
      } catch (error) {
        console.error(`[opencode_ask] error: ${error instanceof Error ? error.message : String(error)}`);
        return {
          isError: true,
          content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }]
        };
      } finally {
        if (request) await deleteExchange(request.workspace, request.id);
      }
    })();
    active.add(operation);
    void operation.then(() => active.delete(operation), () => active.delete(operation));
    return operation;
  }
);

let shutdownPromise: Promise<void> | undefined;
function shutdown(): Promise<void> {
  return shutdownPromise ??= (async () => {
    await server.close();
    await Promise.allSettled([...active]);
  })().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

process.stdin.once("end", () => void shutdown());
process.stdin.once("error", () => void shutdown());
process.stdout.once("error", () => void shutdown());
process.once("SIGINT", () => { process.exitCode = 130; void shutdown(); });
process.once("SIGTERM", () => { process.exitCode = 143; void shutdown(); });
process.once("uncaughtException", (error) => { console.error(error); process.exitCode = 1; void shutdown(); });
process.once("unhandledRejection", (error) => { console.error(error); process.exitCode = 1; void shutdown(); });

let sweeping = false;
async function sweep(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    await cleanupAbandonedRequests();
  } catch (error) {
    console.error("Could not clean abandoned OpenCode requests:", error);
  } finally {
    sweeping = false;
  }
}
void sweep();
setInterval(() => void sweep(), 30_000).unref();

server.connect(new StdioServerTransport()).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
  void shutdown();
});
