import { z } from "zod/v4";

export const ToolStateSchema = z.object({
  status: z.enum(["pending", "running", "completed", "error"]),
  input: z.record(z.string(), z.unknown()).optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  title: z.string().optional(),
  time: z
    .object({
      start: z.number(),
      end: z.number().optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ToolState = z.infer<typeof ToolStateSchema>;

export const MessagePartSchema = z
  .object({
    id: z.string(),
    type: z.enum(["text", "reasoning", "tool", "file", "step-start", "step-finish", "snapshot", "patch"]),
    text: z.string().optional(),
    tool: z.string().optional(),
    state: ToolStateSchema.optional(),
    snapshot: z.string().optional(),
    messageID: z.string().optional(),
    callID: z.string().optional(),
  })
  .passthrough();
export type MessagePart = z.infer<typeof MessagePartSchema>;

export const MessageSchema = z.object({
  id: z.string(),
  type: z.enum(["user", "assistant"]),
  text: z.string().optional(),
  // Failure reason for a run that ended without an answer (for example
  // "Agent not found"); rendered inline on the message when present.
  error: z.string().optional(),
  time: z.object({
    created: z.number(),
    completed: z.number().optional(),
  }).optional(),
  // Note: parts are stored separately in store.part[messageID], not on Message
});
export type Message = z.infer<typeof MessageSchema>;

export const AgentSchema = z.object({
  name: z.string(),
  // The v2 server identifies agents by a lowercase id ("build", "main");
  // `name` is the display name. Session.agent and agent-switch/prompt APIs
  // expect the id, so the webview carries both.
  id: z.string().optional(),
  description: z.string().optional(),
  mode: z.enum(["subagent", "primary", "all"]),
  builtIn: z.boolean().optional(),
  options: z
    .object({
      color: z.string().optional(),
    })
    .catchall(z.unknown())
    .optional(),
});
export type Agent = z.infer<typeof AgentSchema>;

export const FileDiffSchema = z.object({
  file: z.string(),
  before: z.string(),
  after: z.string(),
  additions: z.number(),
  deletions: z.number(),
});
export type FileDiff = z.infer<typeof FileDiffSchema>;

export const SessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectID: z.string(),
  // The v2 server reports the agent id the session runs under ("main",
  // "todoer", or a stale display name); the webview uses it so reopening a
  // session sends prompts under the session's real agent.
  agent: z.string().optional(),
  // The v2 server nests the working directory under `location.directory`;
  // older shapes put it at the top level. Accept both.
  directory: z.string().optional(),
  location: z.object({ directory: z.string() }).optional(),
  parentID: z.string().optional(),
  time: z.object({
    created: z.number(),
    updated: z.number(),
  }),
  summary: z.object({
    additions: z.number(),
    deletions: z.number(),
    files: z.number(),
    diffs: z.array(FileDiffSchema).optional(),
  }).optional(),
});
export type Session = z.infer<typeof SessionSchema>;

export const IncomingMessageSchema = z
  .object({
    id: z.string(),
    role: z.enum(["user", "assistant"]).optional(),
    text: z.string().optional(),
    parts: z.array(MessagePartSchema.passthrough()).optional(),
  })
  .passthrough();
export type IncomingMessage = z.infer<typeof IncomingMessageSchema>;

export const PermissionSchema = z.object({
  id: z.string(),
  permission: z.string(),
  patterns: z.array(z.string()).optional(),
  sessionID: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  always: z.array(z.string()).optional(),
  tool: z.object({
    messageID: z.string(),
    callID: z.string(),
  }).optional(),
});
export type Permission = z.infer<typeof PermissionSchema>;

// Question requests from the OpenCode server (the `question` tool). These are
// distinct from permissions: the agent asks the user a multiple-choice or
// free-text question and waits for an answer.
export const QuestionOptionSchema = z.object({
  label: z.string(),
  description: z.string(),
});
export type QuestionOption = z.infer<typeof QuestionOptionSchema>;

export const QuestionInfoSchema = z.object({
  question: z.string(),
  header: z.string(),
  options: z.array(QuestionOptionSchema),
  multiple: z.boolean().optional(),
  custom: z.boolean().optional(),
});
export type QuestionInfo = z.infer<typeof QuestionInfoSchema>;

export const QuestionSchema = z.object({
  id: z.string(),
  sessionID: z.string(),
  questions: z.array(QuestionInfoSchema),
  tool: z.object({
    messageID: z.string(),
    callID: z.string(),
  }).optional(),
});
export type Question = z.infer<typeof QuestionSchema>;

export const ContextInfoSchema = z.object({
  usedTokens: z.number(),
  limitTokens: z.number(),
  percentage: z.number(),
});
export type ContextInfo = z.infer<typeof ContextInfoSchema>;

export const FileChangesInfoSchema = z.object({
  fileCount: z.number(),
  additions: z.number(),
  deletions: z.number(),
});
export type FileChangesInfo = z.infer<typeof FileChangesInfoSchema>;

// Host -> Webview messages
export const HostMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("init"),
      ready: z.boolean(),
      workspaceRoot: z.string().optional(),
      serverUrl: z.string().optional(),
      currentSessionId: z.string().nullish(),
      currentSessionTitle: z.string().optional(),
      currentSessionMessages: z.array(IncomingMessageSchema).optional(),
      defaultAgent: z.string().optional(),
      // Per-session agent overrides persisted by the host, so reopening a
      // session keeps the mode the user picked (e.g. leaving Plan mode).
      sessionAgents: z.record(z.string(), z.string()).optional(),
      // Basic auth for the shared OpenCode server. The webview attaches it to
      // direct fetches; the host proxy adds it itself inside VS Code.
      serverPassword: z.string().optional(),
    })
    .transform((v) => ({
      ...v,
      currentSessionId: v.currentSessionId ?? undefined,
    })),
  z.object({
    type: z.literal("error"),
    message: z.string(),
  }),
  // Proxy fetch/SSE messages for CORS bypass
  z.object({
    type: z.literal("proxyFetchResult"),
    id: z.string(),
    ok: z.boolean(),
    status: z.number().optional(),
    statusText: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    bodyText: z.string().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal("sseEvent"),
    id: z.string(),
    data: z.string(),
  }),
  z.object({
    type: z.literal("sseError"),
    id: z.string(),
    error: z.string(),
  }),
  z.object({
    type: z.literal("sseClosed"),
    id: z.string(),
  }),
  z.object({
    type: z.literal("sseStatus"),
    id: z.string(),
    status: z.enum(["connecting", "connected", "reconnecting", "closed"]),
    attempt: z.number().optional(),
    nextRetryMs: z.number().optional(),
    reason: z.enum(["aborted", "error", "manual"]).optional(),
  }),
  z.object({
    type: z.literal("editor-selection"),
    filePath: z.string(),
    fileUrl: z.string(),
    selection: z
      .object({
        startLine: z.number(),
        endLine: z.number(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("search-files-result"),
    files: z.array(z.string()),
  }),
  z.object({
    type: z.literal("mcp-questions"),
    questions: z.array(
      z.object({
        request: z.object({
          id: z.string(),
          sessionID: z.string(),
          questions: z.array(
            z.object({
              question: z.string(),
              header: z.string(),
              options: z.array(z.object({ label: z.string(), description: z.string() })),
              multiple: z.boolean().optional(),
              custom: z.boolean().optional(),
            })
          ),
        }),
        status: z.string(),
        stale: z.boolean(),
        firstSeenAt: z.number(),
        directory: z.string().optional(),
        sessionActive: z.boolean().nullable().optional(),
        provider: z.literal("mcp").optional(),
      })
    ),
  }),
  // Cached Splash activity for a messageId (retry path / partial display).
  z.object({
    type: z.literal("splash-cache"),
    messageId: z.string(),
    ok: z.boolean(),
    status: z.enum(["in_flight", "completed", "failed"]).optional(),
    events: z
      .array(
        z.object({
          at: z.number(),
          kind: z.string(),
          partID: z.string().optional(),
          tool: z.string().optional(),
          text: z.string().optional(),
        })
      )
      .optional(),
    error: z.string().optional(),
  }),
  // Resolved incoming images for a message: webview-safe URIs plus metadata.
  z.object({
    type: z.literal("image-resolved"),
    messageID: z.string(),
    images: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        mime: z.string(),
        url: z.string(),
        size: z.number().optional(),
        origin: z.enum(["outgoing", "incoming"]),
        messageID: z.string().optional()
      })
    ),
  }),
  // Select a session in the chat view (used by the Todoer cards'
  // "Open session" jump-to-session buttons).
  z.object({
    type: z.literal("select-session"),
    sessionId: z.string(),
  }),
  // QuestionGate section configuration: the chat webview renders questions
  // inline (copilot-style card) while the Questions section is disabled.
  z.object({
    type: z.literal("opencode-config"),
    questionsSection: z.boolean(),
  }),
  // A persisted composer draft for a session key (host → webview).
  z.object({
    type: z.literal("draft"),
    key: z.string(),
    text: z.string(),
    content: z.unknown().optional(),
  }),
  // Start a brand-new conversation in the chat view (command palette
  // "OpenCode: New Conversation").
  z.object({
    type: z.literal("new-session"),
  }),
]);
export type HostMessage = z.infer<typeof HostMessageSchema>;

// Additional webview messages for proxy fetch abort
export const ProxyFetchAbortSchema = z.object({
  type: z.literal("proxyFetchAbort"),
  id: z.string(),
});
export type ProxyFetchAbort = z.infer<typeof ProxyFetchAbortSchema>;

// Webview -> Host messages
export const WebviewMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
  }),
  z.object({
    type: z.literal("agent-changed"),
    agent: z.string(),
    // When set, the choice is a per-session override (persisted so the
    // session does not snap back to its server-side agent on reload);
    // without it the choice is the global default for new sessions.
    sessionId: z.string().optional(),
  }),
  z.object({
    type: z.literal("session-changed"),
    sessionId: z.string().nullish(),
  }),
  z.object({
    type: z.literal("open-file"),
    url: z.string(),
    startLine: z.number().optional(),
    endLine: z.number().optional(),
  }),
  z.object({
    type: z.literal("search-files"),
    query: z.string(),
  }),
  // Forwarded by the chat webview so the Questions sidebar view can show
  // the same pending questions (and the current conversation for its filter).
  z.object({
    type: z.literal("questions-state"),
    questions: z.array(QuestionSchema),
    currentSessionId: z.string().nullish(),
  }),
  // Resolve a copilot-bridge (opencode_ask) question from an inline card in
  // the chat webview: respond with answers, cancel, or quit the wait.
  z.object({
    type: z.literal("mcp-question-resolve"),
    requestId: z.string(),
    decision: z.enum(["respond", "cancel", "quit"]),
    answers: z.array(z.array(z.string())).optional(),
  }),
  // Composer draft persistence: the webview saves/clears/requests the
  // per-session draft text + editor JSON through the extension host so it
  // survives conversation switches, webview reloads, and VS Code restarts.
  z.object({
    type: z.literal("draft-save"),
    key: z.string(),
    text: z.string(),
    content: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("draft-clear"),
    key: z.string(),
  }),
  z.object({
    type: z.literal("draft-request"),
    key: z.string(),
  }),
  // MessageId retry protocol: register/refresh a messageId with QuestionGate
  // so timeouts can be retried with cached partial events instead of
  // duplicating work.
  z.object({
    type: z.literal("message-track"),
    messageId: z.string(),
    sessionId: z.string().nullish(),
  }),
  z.object({
    type: z.literal("message-complete"),
    messageId: z.string(),
    status: z.enum(["completed", "failed"]),
    detail: z.string().optional(),
  }),
  // Manual retry of an in-flight message with the same messageId.
  z.object({
    type: z.literal("message-retry"),
    messageId: z.string(),
  }),
  // Image attachments: outgoing images are mirrored into the QuestionGate
  // image store; incoming images are resolved from the store into
  // webview-safe URIs; image-open shows a stored image at full size.
  z.object({
    type: z.literal("image-store"),
    image: z.object({
      id: z.string(),
      name: z.string(),
      mime: z.string(),
      url: z.string(),
      size: z.number().optional(),
      origin: z.enum(["outgoing", "incoming"]),
      messageID: z.string().optional()
    }),
    messageId: z.string().optional()
  }),
  z.object({
    type: z.literal("image-resolve"),
    messageID: z.string(),
    imageIds: z.array(z.string())
  }),
  z.object({
    type: z.literal("image-open"),
    image: z.object({
      id: z.string(),
      name: z.string(),
      mime: z.string(),
      url: z.string(),
      size: z.number().optional(),
      origin: z.enum(["outgoing", "incoming"]),
      messageID: z.string().optional()
    })
  }),
]);
export type WebviewMessage = z.infer<typeof WebviewMessageSchema>;

// Helper functions for parsing messages with validation
export function parseHostMessage(data: unknown): HostMessage | null {
  const result = HostMessageSchema.safeParse(data);
  if (result.success) {
    return result.data;
  }
  console.warn("[messages] Invalid host message:", result.error);
  return null;
}

export function parseWebviewMessage(data: unknown): WebviewMessage | null {
  const result = WebviewMessageSchema.safeParse(data);
  if (result.success) {
    return result.data;
  }
  console.warn("[messages] Invalid webview message:", result.error);
  return null;
}
