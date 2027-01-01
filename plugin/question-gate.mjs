const GATE_NOTE =
  "\n\nNOTE: The user answers your questions in the QuestionGate window. When this tool returns, its output " +
  "includes a 'Open in QuestionGate' link — include that link in your visible reply text so the user can " +
  "reopen the question. If the tool errors with 'The user dismissed this question', stop and briefly " +
  "summarize where the conversation stopped.";

const APPROVAL_RUNTIME_NOTE =
  "\n\nNOTE: QuestionGate approval capture is not enabled for this OpenCode runtime. Before relying on an " +
  "approval prompt, tell the user to install it with `dotnet tool install --global QuestionGate.Runtime`, " +
  "run `questiongate-runtime install`, and restart OpenCode.";

const GATE_CACHE_MAX = 200;

export default {
  id: "question-gate",
  server: async (input) => {
    const cache = new Map();
    const approvalSupport = await checkApprovalSupport(
      input.serverUrl?.toString() ?? "",
      input.directory
    );

    const cacheSet = (key, value) => {
      if (!key || !value) return;
      if (cache.size >= GATE_CACHE_MAX) {
        const first = cache.keys().next().value;
        if (first) cache.delete(first);
      }
      cache.set(key, value);
    };

    return {
      event: async ({ event }) => {
        if (event?.type !== "question.v2.asked") return;
        const p = event.properties;
        if (!p?.id || !p?.sessionID) return;
        const toolKey = p.tool?.callID ?? p.tool?.messageID;
        if (toolKey) cacheSet(`${p.sessionID}|${toolKey}`, p.id);
        cacheSet(`${p.sessionID}|${p.id}`, p.id);
      },
      "tool.definition": async (i, o) => {
        if (approvalSupport === false && !o.description.includes("QuestionGate.Runtime")) {
          o.description += APPROVAL_RUNTIME_NOTE;
        }
        if (i.toolID === "question" && !o.description.includes("QuestionGate")) {
          o.description = o.description + GATE_NOTE;
        }
      },
      "tool.execute.after": async (i, o) => {
        if (i.tool !== "question") return;
        try {
          let requestId = i.callID ? cache.get(`${i.sessionID}|${i.callID}`) : undefined;
          if (!requestId) {
            requestId = await lookupRequest(
              input.serverUrl?.toString() ?? "",
              input.directory,
              i.sessionID,
              i.callID
            );
          }
          if (requestId && typeof o.output === "string" && !o.output.includes("questiongate://")) {
            o.output = `${o.output}\n\n[Open in QuestionGate](questiongate://open?request=${requestId}&session=${i.sessionID})`;
            if (o.metadata && typeof o.metadata === "object") {
              o.metadata.questionGateRequest = requestId;
            }
          }
        } catch {
          /* never break the tool */
        }
      }
    };
  }
};

async function checkApprovalSupport(base, directory) {
  if (!base || !directory || typeof fetch !== "function") return undefined;
  const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const current = await fetch(`${base.replace(/\/$/, "")}/api/permission/request?${query}`, {
      signal: controller.signal
    });
    if (current.status !== 404) return current.ok ? true : undefined;
    const legacy = await fetch(
      `${base.replace(/\/$/, "")}/permission?directory=${encodeURIComponent(directory)}`,
      { signal: controller.signal }
    );
    if (legacy.status === 404) return false;
    return legacy.ok ? true : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

async function lookupRequest(base, directory, sessionID, callID) {
  if (!base || !directory || !sessionID || typeof fetch !== "function") return undefined;
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/question?directory=${encodeURIComponent(directory)}`);
    if (!res.ok) return undefined;
    const list = await res.json();
    if (!Array.isArray(list)) return undefined;
    const match =
      (callID && list.find((q) => q.sessionID === sessionID && q.tool?.callID === callID)) ||
      list.find((q) => q.sessionID === sessionID);
    return match?.id;
  } catch {
    return undefined;
  }
}
