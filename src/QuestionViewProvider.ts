import * as vscode from "vscode";
import { OpenCodeService } from "./OpenCodeService";
import { getLogger } from "./extension";
import { respondToCopilotRequest } from "./copilot-bridge";
import type { GateQuestion, GateSession } from "./types";
import type { Question } from "./shared/messages";

// Webview -> extension messages used by the Questions view.
type QuestionViewMessage =
  | { type: "ready" }
  | { type: "question-resolve"; requestId: string; decision: "respond" | "cancel" | "quit"; answers?: string[] }
  | { type: "question-answer"; requestID: string; answers: string[][] }
  | { type: "question-reject"; requestID: string };

interface PendingEntry {
  id: string; // request id (mcp ids keep their "mcp:" prefix)
  source: "opencode" | "copilot";
  sessionID: string;
  questions: Question["questions"];
  firstSeenAt: number;
  stale: boolean;
  provider?: "mcp";
}

/**
 * Sidebar view (opencode.questionView) that lists every pending question
 * across conversations with a dropdown selector, a state icon, last-update
 * time, and a filter that limits the list to the currently open chat
 * conversation.
 *
 * Data is event-driven: the extension host pushes MCP bridge questions
 * (from the copilot-bridge poller) and OpenCode questions (from the chat
 * webview's SSE stream) via {@link setCopilotQuestions} /
 * {@link setOpenCodeQuestions}. A 1-second timer only refreshes the
 * relative-time labels.
 */
export class QuestionViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "opencode.questionView";

  private view?: vscode.WebviewView;
  private webviewReady = false;
  private pendingCopilot: GateQuestion[] = [];
  private copilotSessionTitles = new Map<string, string>();
  private opencodeQuestions = new Map<string, Question>();
  private opencodeFirstSeen = new Map<string, number>();
  private currentSessionId: string | null = null;
  private refreshTimer?: NodeJS.Timeout;
  private disposed = false;
  private knownQuestionIds = new Set<string>();

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _openCodeService: OpenCodeService,
  ) {}

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    const logger = getLogger();
    this.view = webviewView;
    this.webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "out")],
    };
    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);
    this._push();

    webviewView.webview.onDidReceiveMessage(async (data: unknown) => {
      if (typeof data !== "object" || data === null) return;
      const msg = data as QuestionViewMessage & Record<string, unknown>;
      switch (msg.type) {
        case "ready":
          this.webviewReady = true;
          this._push();
          break;
        case "question-resolve":
          await this._resolveCopilot(msg.requestId, msg.decision, msg.answers);
          break;
        case "question-answer":
          await this._answerOpenCode(msg.requestID, msg.answers);
          break;
        case "question-reject":
          await this._rejectOpenCode(msg.requestID);
          break;
      }
    });

    // Refresh the "last update" labels on a fixed cadence; the underlying
    // question lists only change via the push APIs below.
    this.refreshTimer = setInterval(() => this._push(), 1000);
    this.refreshTimer.unref();

    webviewView.onDidDispose(() => {
      this.view = undefined;
      this.webviewReady = false;
      if (this.refreshTimer) clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    });

    logger.info("Questions view resolved");
  }

  // ------------------------------------------------------------------
  // Public API — called from the extension host
  // ------------------------------------------------------------------

  /** Update the MCP bridge questions (pushed by the bridgeTimer). */
  setCopilotQuestions(questions: GateQuestion[], sessions: GateSession[]) {
    this.pendingCopilot = questions;
    this.copilotSessionTitles = new Map(sessions.map((s) => [s.id, s.title]));
    this._push();
  }

  /** Update the OpenCode questions (pushed from the chat webview via SSE). */
  setOpenCodeQuestions(questions: Map<string, Question>) {
    const now = Date.now();
    this.opencodeFirstSeen = new Map(
      [...questions.keys()].map((id) => [id, this.opencodeFirstSeen.get(id) ?? now]),
    );
    this.opencodeQuestions = questions;
    this._push();
  }

  /** Current runtime questions, for the host-side merge poll in extension.ts. */
  getOpenCodeQuestions(): Map<string, Question> {
    return this.opencodeQuestions;
  }

  /** Update the currently open chat conversation so the filter can match. */
  setCurrentSession(sessionId: string | null) {
    this.currentSessionId = sessionId;
    this._push();
  }

  dispose() {
    this.disposed = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------

  private async _resolveCopilot(requestId: string, decision: "respond" | "cancel" | "quit", answers?: string[]) {
    try {
      const dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!dir) return;
      respondToCopilotRequest(dir, requestId, decision, answers);
      this.pendingCopilot = this.pendingCopilot.filter((q) => q.request.id !== requestId);
    } catch (e) {
      getLogger().warn(`Questions view: failed to resolve ${requestId}: ${e instanceof Error ? e.message : String(e)}`);
    }
    this._push();
  }

  private async _answerOpenCode(requestID: string, answers: string[][]) {
    try {
      const client = this._openCodeService.getClient();
      if (!client) return;
      const dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      await client.question.reply({ requestID, answers, ...(dir ? { directory: dir } : {}) });
      // The chat webview's SSE stream will deliver question.replied and
      // push the updated list back through setOpenCodeQuestions.
    } catch (e) {
      getLogger().warn(`Questions view: failed to answer ${requestID}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async _rejectOpenCode(requestID: string) {
    try {
      const client = this._openCodeService.getClient();
      if (!client) return;
      const dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      await client.question.reject({ requestID, ...(dir ? { directory: dir } : {}) });
      // The chat webview's SSE stream will deliver question.rejected and
      // push the updated list back through setOpenCodeQuestions.
    } catch (e) {
      getLogger().warn(`Questions view: failed to reject ${requestID}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------

  private _buildEntries(): PendingEntry[] {
    const entries: PendingEntry[] = [];
    for (const [id, q] of this.opencodeQuestions) {
      entries.push({
        id,
        source: "opencode",
        sessionID: q.sessionID,
        questions: q.questions,
        firstSeenAt: this.opencodeFirstSeen.get(id) ?? Date.now(),
        stale: false,
      });
    }
    for (const gq of this.pendingCopilot) {
      entries.push({
        id: gq.request.id,
        source: "copilot",
        sessionID: gq.request.sessionID,
        questions: gq.request.questions,
        firstSeenAt: gq.firstSeenAt,
        stale: gq.stale,
        provider: gq.provider,
      });
    }
    return entries;
  }

  private _push() {
    if (this.disposed) return;
    const entries = this._buildEntries();
    const key = (entry: PendingEntry) => `${entry.source}:${entry.id}`;
    const fresh = entries.filter((entry) => !this.knownQuestionIds.has(key(entry)));
    this.knownQuestionIds = new Set(entries.map(key));
    if (fresh.length && vscode.workspace.getConfiguration("opencode").get<boolean>("notify", true)) {
      const label = fresh.length === 1
        ? fresh[0].questions.map((q) => q.header || q.question).filter(Boolean).join(" · ") || "a question"
        : `${fresh.length} questions`;
      void vscode.window.showWarningMessage(
        `OpenCode: ${label} — waiting for your answer.`,
        "Open Questions",
      ).then((choice) => {
        if (choice === "Open Questions" && !this.disposed) {
          void vscode.commands.executeCommand("opencode.questionView.focus").then(undefined, (error: unknown) => {
            getLogger().warn(`Questions view: failed to focus: ${String(error)}`);
          });
        }
      }, (error: unknown) => {
        getLogger().warn(`Questions view: notification failed: ${String(error)}`);
      });
    }
    if (this.view) {
      this.view.badge = entries.length
        ? { value: entries.length, tooltip: `${entries.length} pending question${entries.length === 1 ? "" : "s"}` }
        : undefined;
    }
    if (!this.view || !this.webviewReady) return;
    const now = Date.now();
    const payload = entries.map((e) => ({
      id: e.id,
      source: e.source,
      sessionID: e.sessionID,
      sessionTitle: this._sessionTitle(e),
      questions: e.questions,
      firstSeenAt: e.firstSeenAt,
      stale: e.stale,
      provider: e.provider,
      ageLabel: this._ageLabel(e.firstSeenAt, now),
    }));
    void this.view.webview.postMessage({ type: "questions", questions: payload, currentSessionId: this.currentSessionId });
  }

  private _sessionTitle(entry: PendingEntry): string {
    return this.copilotSessionTitles.get(entry.sessionID) ?? entry.sessionID;
  }

  private _ageLabel(firstSeenAt: number, now: number): string {
    const diff = Math.max(0, now - firstSeenAt);
    const seconds = Math.floor(diff / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  }

  private _getHtmlForWebview(_webview: vscode.Webview): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  body {
    margin: 0;
    padding: 0;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
  }
  .qg-container { display: flex; flex-direction: column; gap: 8px; padding: 8px; }
  .qg-toolbar { display: flex; align-items: center; gap: 6px; }
  .qg-select {
    flex: 1;
    min-width: 0;
    background: var(--vscode-dropdown-background);
    color: var(--vscode-dropdown-foreground);
    border: 1px solid var(--vscode-dropdown-border);
    border-radius: 2px;
    padding: 3px 4px;
    font-size: var(--vscode-font-size);
  }
  .qg-filter {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    white-space: nowrap;
    cursor: pointer;
    user-select: none;
  }
  .qg-empty { padding: 12px 8px; color: var(--vscode-descriptionForeground); font-style: italic; }
  .qg-card {
    border: 1px solid var(--vscode-panel-border);
    border-radius: 4px;
    background: var(--vscode-editor-background);
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .qg-card--stale { border-color: var(--vscode-editorWarning-foreground); }
  .qg-card__head { display: flex; align-items: center; gap: 6px; }
  .qg-icon { font-size: 14px; line-height: 1; flex-shrink: 0; }
  .qg-icon--pending { color: var(--vscode-editorWarning-foreground); }
  .qg-icon--stale { color: var(--vscode-editorError-foreground); }
  .qg-card__title { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .qg-card__time { font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .qg-card__source { font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px; color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-panel-border); border-radius: 3px; padding: 0 4px; }
  .qg-question { display: flex; flex-direction: column; gap: 4px; }
  .qg-question__header { font-size: 11px; font-weight: 600; color: var(--vscode-descriptionForeground); text-transform: uppercase; letter-spacing: 0.4px; }
  .qg-question__text { font-size: var(--vscode-font-size); }
  .qg-options { display: flex; flex-wrap: wrap; gap: 4px; }
  .qg-option {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: none;
    border-radius: 2px;
    padding: 3px 8px;
    cursor: pointer;
    font-size: var(--vscode-font-size);
  }
  .qg-option:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .qg-option--selected { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .qg-custom {
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border);
    border-radius: 2px;
    padding: 3px 6px;
    font-size: var(--vscode-font-size);
  }
  textarea.qg-custom {
    width: 100%;
    resize: vertical;
    min-height: 40px;
    font-family: inherit;
    line-height: 1.4;
  }
  .qg-actions { display: flex; gap: 6px; align-items: center; }
  .qg-btn {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: none;
    border-radius: 2px;
    padding: 3px 10px;
    cursor: pointer;
    font-size: var(--vscode-font-size);
  }
  .qg-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .qg-btn--primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .qg-btn--primary:hover { background: var(--vscode-button-hoverBackground); }
  .qg-btn--primary:disabled { opacity: 0.5; cursor: default; }
  .qg-btn--danger { background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); }
</style>
</head>
<body>
<div class="qg-container">
  <div class="qg-toolbar">
    <select class="qg-select" id="qg-select" aria-label="Select question">
      <option value="">No pending questions</option>
    </select>
    <label class="qg-filter">
      <input type="checkbox" id="qg-filter" />
      This chat
    </label>
  </div>
  <div id="qg-list"></div>
</div>
<script>
  const vscode = acquireVsCodeApi();
  let questions = [];
  let currentSessionId = null;
  let filterThisChat = false;
  let selectedId = "";
  let renderedId = "";
  let contentKey = "";
  // Each request has a separate form for each question in its chain.
  const forms = new Map();
  let cardIndex = 0;

  const selectEl = document.getElementById("qg-select");
  const filterEl = document.getElementById("qg-filter");
  const listEl = document.getElementById("qg-list");

  filterEl.addEventListener("change", () => {
    filterThisChat = filterEl.checked;
    render();
  });

  selectEl.addEventListener("change", () => {
    selectedId = selectEl.value;
    render();
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || msg.type !== "questions") return;
    questions = msg.questions || [];
    currentSessionId = msg.currentSessionId || null;
    // Drop selections for questions that disappeared.
    const ids = new Set(questions.map((q) => q.id));
    for (const key of forms.keys()) if (!ids.has(key)) forms.delete(key);
    if (selectedId && !ids.has(selectedId)) selectedId = "";
    if (!selectedId && questions.length) selectedId = questions[0].id;
    const nextKey = JSON.stringify([currentSessionId, questions.map(({ ageLabel, ...q }) => q)]);
    if (nextKey !== contentKey) {
      contentKey = nextKey;
      render();
    } else {
      updateAges();
    }
  });

  function visibleQuestions() {
    if (!filterThisChat) return questions;
    return questions.filter((q) => q.sessionID === currentSessionId);
  }

  function formFor(id, index) {
    if (!forms.has(id)) forms.set(id, []);
    const chain = forms.get(id);
    if (!chain[index]) chain[index] = { selected: [], custom: "" };
    return chain[index];
  }

  function ageIcon(q) {
    if (q.stale) return { icon: "⏰", cls: "qg-icon--stale", title: "Stale — no update for a while" };
    return { icon: "❓", cls: "qg-icon--pending", title: "Waiting for your answer" };
  }

  function render() {
    const visible = visibleQuestions();
    // Rebuild the dropdown.
    selectEl.innerHTML = "";
    if (!visible.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = filterThisChat ? "No questions for this chat" : "No pending questions";
      selectEl.appendChild(opt);
      selectEl.disabled = true;
    } else {
      selectEl.disabled = false;
      for (const q of visible) {
        const opt = document.createElement("option");
        opt.value = q.id;
        opt.textContent = optionLabel(q);
        selectEl.appendChild(opt);
      }
      if (!visible.some((q) => q.id === selectedId)) selectedId = visible[0].id;
      selectEl.value = selectedId;
    }

    // Render the selected question's card.
    listEl.innerHTML = "";
    const selected = visible.find((q) => q.id === selectedId);
    if (renderedId !== (selected?.id || "")) {
      renderedId = selected?.id || "";
      cardIndex = 0;
    }
    if (!selected) {
      const empty = document.createElement("div");
      empty.className = "qg-empty";
      empty.textContent = filterThisChat ? "No questions for this chat." : "No pending questions.";
      listEl.appendChild(empty);
      return;
    }
    listEl.appendChild(renderCard(selected));
  }

  function optionLabel(q) {
    const label = q.questions.map((qq) => qq.header || qq.question).filter(Boolean).join(" · ") || q.id;
    return (q.stale ? "⚠ " : "") + label + " — " + q.ageLabel;
  }

  function updateAges() {
    const visible = visibleQuestions();
    for (const opt of selectEl.options) {
      const q = visible.find((entry) => entry.id === opt.value);
      if (q) opt.textContent = optionLabel(q);
    }
    const selected = visible.find((q) => q.id === selectedId);
    const time = listEl.querySelector(".qg-card__time");
    if (selected && time) time.textContent = selected.ageLabel;
  }

  function renderCard(q) {
    const card = document.createElement("div");
    card.className = "qg-card" + (q.stale ? " qg-card--stale" : "");

    const head = document.createElement("div");
    head.className = "qg-card__head";
    const state = ageIcon(q);
    const icon = document.createElement("span");
    icon.className = "qg-icon " + state.cls;
    icon.textContent = state.icon;
    icon.title = state.title;
    const title = document.createElement("span");
    title.className = "qg-card__title";
    title.textContent = q.sessionTitle || q.sessionID;
    const source = document.createElement("span");
    source.className = "qg-card__source";
    source.textContent = q.source === "copilot" ? "MCP" : "OpenCode";
    const time = document.createElement("span");
    time.className = "qg-card__time";
    time.textContent = q.ageLabel;
    head.append(icon, title, source, time);
    card.appendChild(head);

    cardIndex = Math.max(0, Math.min(cardIndex, q.questions.length - 1));

    q.questions.forEach((qi, index) => {
      if (index !== cardIndex) return;
      const form = formFor(q.id, index);
      const block = document.createElement("div");
      block.className = "qg-question";
      if (qi.header) {
        const header = document.createElement("div");
        header.className = "qg-question__header";
        header.textContent = qi.header;
        block.appendChild(header);
      }
      const text = document.createElement("div");
      text.className = "qg-question__text";
      text.textContent = qi.question;
      block.appendChild(text);

      const options = document.createElement("div");
      options.className = "qg-options";
      (qi.options || []).forEach((opt) => {
        const btn = document.createElement("button");
        const isSel = form.selected.includes(opt.label);
        btn.className = "qg-option" + (isSel ? " qg-option--selected" : "");
        btn.textContent = (qi.multiple && isSel ? "✓ " : "") + opt.label;
        btn.title = opt.description || "";
        btn.addEventListener("click", () => {
          if (qi.multiple) {
            const idx = form.selected.indexOf(opt.label);
            if (idx >= 0) form.selected.splice(idx, 1);
            else form.selected.push(opt.label);
          } else {
            form.selected = form.selected.includes(opt.label) ? [] : [opt.label];
          }
          render();
        });
        options.appendChild(btn);
      });
      block.appendChild(options);

      if (qi.custom !== false) {
        const custom = document.createElement("textarea");
        custom.className = "qg-custom";
        custom.rows = 2;
        custom.placeholder = "Additional response (optional) — Enter responds, Shift+Enter adds a line";
        custom.value = form.custom;
        custom.addEventListener("input", () => { form.custom = custom.value; updatePrimary(); });
        custom.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            primary.click();
          }
        });
        block.appendChild(custom);
      }
      card.appendChild(block);
    });

    const actions = document.createElement("div");
    actions.className = "qg-actions";
    if (q.questions.length > 1) {
      const previous = document.createElement("button");
      previous.className = "qg-btn";
      previous.textContent = "‹ Previous";
      previous.disabled = cardIndex === 0;
      previous.addEventListener("click", () => { cardIndex--; render(); });
      const count = document.createElement("span");
      count.textContent = (cardIndex + 1) + " / " + q.questions.length;
      const next = document.createElement("button");
      next.className = "qg-btn";
      next.textContent = "Next ›";
      next.disabled = cardIndex === q.questions.length - 1;
      next.addEventListener("click", () => { cardIndex++; render(); });
      actions.append(previous, count, next);
    }
    const primary = document.createElement("button");
    primary.className = "qg-btn qg-btn--primary";
    primary.textContent = "Respond";
    const updatePrimary = () => {
      const has = q.questions.some((_, index) => {
        const form = formFor(q.id, index);
        return form.selected.length > 0 || form.custom.trim().length > 0;
      });
      primary.disabled = !has;
    };
    primary.addEventListener("click", () => {
      const answers = q.questions.map((_, index) => {
        const f = formFor(q.id, index);
        const parts = [...f.selected];
        if (f.custom.trim()) parts.push(f.custom.trim());
        return parts;
      });
      if (q.source === "copilot") {
        vscode.postMessage({ type: "question-resolve", requestId: q.id, decision: "respond", answers: answers.flat() });
      } else {
        vscode.postMessage({ type: "question-answer", requestID: q.id, answers });
      }
    });
    const cancel = document.createElement("button");
    cancel.className = "qg-btn";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
      if (q.source === "copilot") vscode.postMessage({ type: "question-resolve", requestId: q.id, decision: "cancel" });
      else vscode.postMessage({ type: "question-reject", requestID: q.id });
    });
    const quit = document.createElement("button");
    quit.className = "qg-btn qg-btn--danger";
    quit.textContent = "Quit";
    quit.addEventListener("click", () => {
      if (q.source === "copilot") vscode.postMessage({ type: "question-resolve", requestId: q.id, decision: "quit" });
      else vscode.postMessage({ type: "question-reject", requestID: q.id });
    });
    actions.append(primary, cancel, quit);
    card.appendChild(actions);
    updatePrimary();
    return card;
  }

  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
  }
}