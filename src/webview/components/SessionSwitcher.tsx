import { createSignal, createMemo, createEffect, Show, For, onCleanup } from "solid-js";
import type { Session, Permission, Question } from "../types";
import type { SessionStatus } from "../state/types";

/** A primary session with its child/worker sessions attached. */
export interface SessionGroup {
  session: Session;
  children: Session[];
}

/** Why a session is not actively working — shown as a chip in the dropdown. */
export type IdleReason =
  | { kind: "busy" }
  | { kind: "waiting-question"; count: number }
  | { kind: "waiting-permission"; count: number }
  | { kind: "retrying"; attempt: number; message: string }
  | { kind: "error"; message: string }
  | { kind: "idle" };

interface SessionSwitcherProps {
  sessions: SessionGroup[];
  currentSessionId: string | null;
  currentSessionTitle: string;
  sessionStatus: (sessionId: string) => SessionStatus | null;
  /** Pending permissions keyed by sessionID (for idle-reason chips). */
  permissionsBySession?: () => Map<string, Permission[]>;
  /** Pending questions keyed by sessionID (for idle-reason chips). */
  questionsBySession?: () => Map<string, Question[]>;
  /** Session error messages keyed by sessionID. */
  sessionErrors?: () => Map<string, string>;
  /**
   * Pull a fresh server-wide session status map. Called when the dropdown
   * opens and every few seconds while it stays open, so busy sessions show
   * their working indicator even when the busy transition happened before
   * the webview connected.
   */
  onRefreshStatuses?: () => void;
  onSessionSelect: (sessionId: string) => void;
  onRefreshSessions: () => Promise<void>;
}

function workspaceLabel(directory: string | undefined): string {
  if (!directory) return "?";
  const parts = directory.split("/").filter(Boolean);
  return parts[parts.length - 1] || directory;
}

function idleReasonFor(
  session: Session,
  status: SessionStatus | null,
  permissionsBySession: (() => Map<string, Permission[]>) | undefined,
  questionsBySession: (() => Map<string, Question[]>) | undefined,
  sessionErrors: (() => Map<string, string>) | undefined,
): IdleReason {
  if (status?.type === "busy") return { kind: "busy" };
  const perms = permissionsBySession?.().get(session.id) ?? [];
  const questions = questionsBySession?.().get(session.id) ?? [];
  if (questions.length > 0) {
    return { kind: "waiting-question", count: questions.length };
  }
  if (perms.length > 0) {
    return { kind: "waiting-permission", count: perms.length };
  }
  if (status?.type === "retry") {
    return { kind: "retrying", attempt: status.attempt, message: status.message };
  }
  const err = sessionErrors?.().get(session.id);
  if (err) return { kind: "error", message: err };
  return { kind: "idle" };
}

function reasonChip(reason: IdleReason): { label: string; title: string; class: string } | null {
  switch (reason.kind) {
    case "busy":
      return { label: "working", title: "Session is busy", class: "session-reason session-reason--busy" };
    case "waiting-question":
      return {
        label: `question${reason.count > 1 ? ` ×${reason.count}` : ""}`,
        title: "Waiting on your answer to a question",
        class: "session-reason session-reason--waiting",
      };
    case "waiting-permission":
      return {
        label: `permission${reason.count > 1 ? ` ×${reason.count}` : ""}`,
        title: "Waiting on permission approval",
        class: "session-reason session-reason--waiting",
      };
    case "retrying":
      // Hidden on purpose: the retry status line kept stealing focus during
      // long turns; the retry button in the loading indicator remains.
      return null;
    case "error":
      return {
        label: "error",
        title: reason.message,
        class: "session-reason session-reason--error",
      };
    case "idle":
      return { label: "idle", title: "Idle", class: "session-reason session-reason--idle" };
  }
}

export function SessionSwitcher(props: SessionSwitcherProps) {
  const [isOpen, setIsOpen] = createSignal(false);
  const [isLoading, setIsLoading] = createSignal(false);
  const [filter, setFilter] = createSignal("");
  const [spinnerFrame, setSpinnerFrame] = createSignal(0);

  const spinnerFrames = ['\\', '|', '/', '-'];

  const spinnerInterval = setInterval(() => {
    setSpinnerFrame((prev) => (prev + 1) % spinnerFrames.length);
  }, 150);

  onCleanup(() => clearInterval(spinnerInterval));

  // Keep the dropdown's working indicators live: refresh server statuses on
  // open and every 5s while open.
  createEffect(() => {
    if (!isOpen()) return;
    props.onRefreshStatuses?.();
    const timer = setInterval(() => props.onRefreshStatuses?.(), 5000);
    onCleanup(() => clearInterval(timer));
  });

  const filteredGroups = createMemo(() => {
    const needle = filter().trim().toLowerCase();
    if (!needle) return props.sessions;
    return props.sessions
      .map((group) => {
        const ws = workspaceLabel(group.session.directory).toLowerCase();
        const title = (group.session.title ?? "").toLowerCase();
        const parentMatch = ws.includes(needle) || title.includes(needle);
        const children = group.children.filter((child) => {
          const childTitle = (child.title ?? "").toLowerCase();
          return parentMatch || ws.includes(needle) || childTitle.includes(needle);
        });
        if (parentMatch || children.length > 0) {
          return { session: group.session, children };
        }
        return null;
      })
      .filter((g): g is SessionGroup => g !== null);
  });

  const totalShown = createMemo(() =>
    filteredGroups().reduce((sum, g) => sum + 1 + g.children.length, 0),
  );

  const toggleDropdown = () => {
    const shouldOpen = !isOpen();
    setIsOpen(shouldOpen);

    if (shouldOpen) {
      setIsLoading(true);
      props.onRefreshSessions().finally(() => {
        setIsLoading(false);
      });
    }
  };

  const handleSessionClick = (sessionId: string) => {
    props.onSessionSelect(sessionId);
    setIsOpen(false);
  };

  const formatRelativeTime = (timestamp: number): string => {
    const now = Date.now();
    const diff = now - timestamp;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) return `${days}d ago`;
    if (hours > 0) return `${hours}h ago`;
    if (minutes > 0) return `${minutes}m ago`;
    return "just now";
  };

  const buttonLabel = createMemo(() => {
    const id = props.currentSessionId;
    if (!id) return props.currentSessionTitle || "New Session";
    const group = props.sessions.find((g) => g.session.id === id);
    const child = group
      ? undefined
      : props.sessions.flatMap((g) => g.children).find((c) => c.id === id);
    const session = group?.session ?? child;
    if (!session) return props.currentSessionTitle || "New Session";
    return `[Current - ${workspaceLabel(session.directory)}] ${props.currentSessionTitle || session.title || "New Session"}`;
  });

  const renderRow = (session: Session, isChild: boolean) => {
    const status = () => props.sessionStatus(session.id);
    const isBusy = () => status()?.type === "busy";
    const reason = () =>
      idleReasonFor(
        session,
        status(),
        props.permissionsBySession,
        props.questionsBySession,
        props.sessionErrors,
      );
    const chip = createMemo(() => reasonChip(reason()));

    return (
      <div
        class={`session-item ${isChild ? "session-item--child" : ""} ${
          session.id === props.currentSessionId ? "current" : ""
        }`}
        data-session-id={session.id}
        onClick={() => handleSessionClick(session.id)}
        title={chip()?.title}
      >
        <div class="session-item-title">
          <Show when={isBusy()}>
            <span class="loading-indicator session-status-indicator">
              {spinnerFrames[spinnerFrame()]}
            </span>
          </Show>
          <Show when={!isChild}>
            <span class="session-item-workspace">
              [{workspaceLabel(session.directory)}]
            </span>
          </Show>
          <span class="session-item-name">{session.title || "Untitled"}</span>
          <Show when={chip()}>
            {(c) => <span class={c().class}>{c().label}</span>}
          </Show>
        </div>
        <div class="session-item-time">
          {formatRelativeTime(session.time.updated)}
        </div>
      </div>
    );
  };

  return (
    <div class="session-switcher">
      <button
        class={`session-switcher-button ${isOpen() ? "active" : ""}`}
        onClick={toggleDropdown}
        aria-label="Switch session"
        aria-expanded={isOpen()}
      >
        <span class="session-title">{buttonLabel()}</span>
      </button>

      <Show when={isOpen()}>
        <div class="session-dropdown">
          <div class="session-filter">
            <input
              type="text"
              placeholder="Filter by workspace or title…"
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
              aria-label="Filter sessions"
            />
          </div>
          <Show when={isLoading()}>
            <div class="session-loading">Loading sessions...</div>
          </Show>
          <Show when={!isLoading()}>
            <Show
              when={totalShown() > 0}
              fallback={
                <div class="session-loading">No sessions found</div>
              }
            >
              <For each={filteredGroups()}>
                {(group) => (
                  <>
                    {renderRow(group.session, false)}
                    <For each={group.children}>
                      {(child) => renderRow(child, true)}
                    </For>
                  </>
                )}
              </For>
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  );
}