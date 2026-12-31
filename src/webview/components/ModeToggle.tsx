import { For, Show } from "solid-js";
import type { ChatMode } from "../lib/chatMode";

export type { ChatMode };

interface ModeToggleProps {
  /** The mode the session is currently running under. */
  mode: ChatMode;
  /**
   * When the session runs under a custom agent (neither Plan nor the build
   * agent), its display name is shown as a chip so the user can see what is
   * actually running; clicking Agent moves the session to the build agent.
   */
  customAgentName?: string | null;
  /**
   * Whether each mode's target agent exists on the server. A mode whose
   * agent is missing is disabled (with an explanatory tooltip) instead of
   * silently doing nothing when clicked.
   */
  planAvailable?: boolean;
  agentAvailable?: boolean;
  disabled?: boolean;
  onChange: (mode: ChatMode) => void;
}

const SEGMENTS: Array<{ id: ChatMode; label: string; title: string }> = [
  {
    id: "plan",
    label: "Plan",
    title: "Plan mode — read-only inspection and plan recording, no file edits",
  },
  {
    id: "agent",
    label: "Agent",
    title: "Agent mode — full tool access to build and edit",
  },
];

/**
 * Explicit Plan / Agent mode switch for the composer. Replaces the old
 * cycle-through-all-agents button: the user asked to toggle between the two
 * modes directly, and the toggle stays visible while a turn runs so a
 * conversation stuck in Plan mode can always be switched out of it.
 */
export function ModeToggle(props: ModeToggleProps) {
  const available = (mode: ChatMode) =>
    mode === "plan" ? props.planAvailable !== false : props.agentAvailable !== false;
  return (
    <div class="mode-toggle" role="group" aria-label="Chat mode">
      <Show when={props.customAgentName}>
        {(name) => (
          <span
            class="mode-toggle__custom"
            title={`This session runs under the custom agent "${name()}". Click Agent to move it to the build agent.`}
          >
            {name()}
          </span>
        )}
      </Show>
      <For each={SEGMENTS}>
        {(seg) => (
          <button
            type="button"
            class={`mode-toggle__segment${props.mode === seg.id ? " mode-toggle__segment--active" : ""}`}
            aria-pressed={props.mode === seg.id}
            disabled={props.disabled || !available(seg.id)}
            title={
              available(seg.id)
                ? seg.title
                : `${seg.title} — no ${seg.label} agent on this server`
            }
            onClick={() => {
              if (props.mode !== seg.id) props.onChange(seg.id);
            }}
          >
            {seg.label}
          </button>
        )}
      </For>
    </div>
  );
}