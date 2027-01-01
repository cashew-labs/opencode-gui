import {
  Match,
  Show,
  Switch,
  For,
  createEffect,
  createMemo,
  createSignal,
  type Component,
  type JSX,
} from "solid-js";
import type { Permission } from "../../types";
import { ChevronDownIcon, EnterIcon } from "./ToolCallIcons";
import { logger } from "../../utils/logger";

export interface ToolCallTemplateProps {
  icon: Component;
  header: Component;
  output?: Component;
  footer?: Component;
  isLight?: boolean;
  defaultOpen?: boolean;
  isPending?: boolean;
  /** True while the tool is executing: the card auto-opens and stays expandable. */
  running?: boolean;
  needsPermission?: boolean;
  permission?: Permission;
  onPermissionResponse?: (response: "once" | "always" | "reject") => void;
}

function formatPermissionMessage(perm: Permission): string {
  const type = perm.permission;
  const meta = perm.metadata || {};

  switch (type) {
    case "external_directory": {
      const dir =
        (meta.parentDir as string) ||
        (meta.filepath as string) ||
        perm.patterns?.[0] ||
        "unknown";
      return `Allow access to ${dir}?`;
    }
    case "edit":
      return `Allow editing ${(meta.filepath as string) || "this file"}?`;
    case "read":
      return `Allow reading ${(meta.filepath as string) || "this file"}?`;
    case "bash":
      return `Allow running: ${(meta.command as string) || "this command"}?`;
    default:
      return `Allow ${type}?`;
  }
}

function PermissionButtons(props: {
  onResponse: (response: "once" | "always" | "reject") => void;
  onExplain?: () => void;
}): JSX.Element {
  return (
    <div
      class="tool-permission-buttons"
      role="group"
      aria-label="Permission request"
    >
      <Show when={props.onExplain}>
        <button
          class="permission-button permission-button--quiet"
          onClick={(e) => {
            e.stopPropagation();
            props.onExplain?.();
          }}
          aria-label="Explain this request"
        >
          explain
        </button>
      </Show>
      <button
        class="permission-button permission-button--quiet"
        onClick={(e) => {
          e.stopPropagation();
          props.onResponse("reject");
        }}
        aria-label="Reject"
      >
        reject
      </button>
      <div class="permission-spacer" />
      <button
        class="permission-button permission-button--quiet"
        onClick={(e) => {
          e.stopPropagation();
          props.onResponse("always");
        }}
        aria-label="Allow always"
      >
        always
      </button>
      <button
        class="permission-button permission-button--primary"
        onClick={(e) => {
          e.stopPropagation();
          props.onResponse("once");
        }}
        aria-label="Allow once"
      >
        once
        <EnterIcon />
      </button>
    </div>
  );
}

export function ToolCallTemplate(props: ToolCallTemplateProps) {
  const [isOpen, setIsOpen] = createSignal(props.defaultOpen ?? false);
  const [toolCallRef, setToolCallRef] = createSignal<HTMLDivElement | null>(
    null,
  );
  // Permission prompt extras: an Explain toggle (why is this being asked) and
  // a feedback field whose text is logged with the decision so the approval
  // system can learn from it.
  const [showExplain, setShowExplain] = createSignal(false);
  const [feedback, setFeedback] = createSignal("");

  const explainLines = createMemo(() => {
    const perm = props.permission;
    if (!perm) return [];
    const meta = (perm.metadata ?? {}) as Record<string, unknown>;
    const lines: string[] = [`Type: ${perm.permission}`];
    const patterns = meta.patterns as string[] | undefined;
    const command = meta.command ?? patterns?.[0];
    if (typeof command === "string") lines.push(`Command: ${command}`);
    if (typeof meta.filepath === "string") lines.push(`File: ${meta.filepath}`);
    if (patterns?.length) lines.push(`Patterns: ${patterns.join(", ")}`);
    if (typeof meta.description === "string") lines.push(meta.description);
    return lines;
  });

  const respondWithFeedback = (response: "once" | "always" | "reject") => {
    const text = feedback().trim();
    if (text) {
      logger.info("[Permission] feedback with decision", {
        permissionId: props.permission?.id,
        response,
        feedback: text,
      });
    }
    handlePermissionResponse(response);
  };

  const hasOutput = () => !!props.output;
  // The card is expandable once there is output OR while the tool runs, so a
  // running command can be collapsed/expanded and its partial output seen.
  const expandable = () => hasOutput() || !!props.running;

  // Auto-focus when permission prompt appears
  createEffect(() => {
    if (props.needsPermission) {
      toolCallRef()?.focus();
    }
  });

  // Copilot-style sections: a running tool opens so partial output is
  // visible as it arrives; when the run ends the section collapses again and
  // can be reopened at any time while there is output.
  let wasRunning = !!props.running;
  createEffect(() => {
    const running = !!props.running;
    if (running) {
      setIsOpen(true);
    } else if (wasRunning) {
      setIsOpen(false);
    }
    wasRunning = running;
  });

  const handlePermissionResponse = (response: "once" | "always" | "reject") => {
    const perm = props.permission;
    if (perm?.id && props.onPermissionResponse) {
      props.onPermissionResponse(response);
    }
  };

  return (
    <Switch>
      <Match when={props.isLight}>
        <div class="tool-call-light">
          <props.icon />
          <props.header />
        </div>
      </Match>
      <Match when={!props.isLight}>
        <div
          ref={setToolCallRef}
          class="tool-call"
          classList={{
            "tool-call--needs-permission": props.needsPermission,
            "tool-call--pending": props.isPending,
          }}
          tabIndex={props.needsPermission ? 0 : undefined}
          onKeyDown={(e) => {
            if (props.needsPermission && e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              handlePermissionResponse("once");
            }
          }}
        >
          {/* Tool header */}
          <div
            class="tool-header"
            onClick={() => expandable() && setIsOpen(!isOpen())}
            style={{ cursor: expandable() ? "pointer" : "default" }}
          >
            <span class="tool-icon">
              <props.icon />
            </span>
            <props.header />
            <Show when={hasOutput() || isOpen()}>
              <span class="tool-icon">
                <ChevronDownIcon isOpen={isOpen()} />
              </span>
            </Show>
          </div>

          {/* Permission prompt */}
          <Show when={props.needsPermission && props.permission}>
            <div class="tool-permission-prompt">
              <div class="tool-permission-message">
                {formatPermissionMessage(props.permission!)}
              </div>
              <Show when={showExplain()}>
                <div class="tool-permission-explain">
                  <For each={explainLines()}>
                    {(line) => (
                      <div class="tool-permission-explain__line">{line}</div>
                    )}
                  </For>
                </div>
              </Show>
              <input
                class="tool-permission-feedback"
                type="text"
                placeholder="What should the approval system have understood?"
                value={feedback()}
                onInput={(e) => setFeedback(e.currentTarget.value)}
                aria-label="Feedback for the approval system"
              />
              <PermissionButtons
                onResponse={respondWithFeedback}
                onExplain={() => setShowExplain((v) => !v)}
              />
            </div>
          </Show>

          {/* Output */}
          <Show when={isOpen() && props.output}>
            <div class="tool-output-container">
              {props.output && <props.output />}
            </div>
          </Show>

          {/* Footer */}
          {props.footer && <props.footer />}
        </div>
      </Match>
    </Switch>
  );
}
