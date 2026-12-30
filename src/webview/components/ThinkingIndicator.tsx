
import { Show, createSignal, onCleanup, createMemo } from "solid-js";

export interface RetryStateInfo {
  messageID: string;
  sessionId: string;
  autoRetryAt: number;
  attempts: number;
  lastActivityAt: number;
}

interface ThinkingIndicatorProps {
  when: boolean;
  // MessageId retry protocol: when the in-flight message has retry tracking,
  // show the retry count, the auto-retry countdown, and a manual retry button.
  retryState?: RetryStateInfo | null;
  onRetry?: () => void;
}

export function ThinkingIndicator(props: ThinkingIndicatorProps) {
  const frames = ['\\', '|', '/', '-'];
  const [frameIndex, setFrameIndex] = createSignal(0);
  const [now, setNow] = createSignal(Date.now());

  const interval = setInterval(() => {
    setFrameIndex((prev) => (prev + 1) % frames.length);
    setNow(Date.now());
  }, 150);

  onCleanup(() => clearInterval(interval));

  const retryInfo = createMemo(() => {
    const state = props.retryState;
    if (!state || !props.when) return null;
    const secondsToAuto = Math.max(0, Math.ceil((state.autoRetryAt - now()) / 1000));
    return {
      attempts: state.attempts,
      secondsToAuto,
      idleSeconds: Math.max(0, Math.round((now() - state.lastActivityAt) / 1000))
    };
  });

  return (
    <Show when={props.when}>
      <div class="loading-indicator">
        {frames[frameIndex()]}
        <Show when={retryInfo()}>
          {(info) => (
            <span class="retry-indicator">
              <button
                type="button"
                class="retry-button"
                title="Re-send with the same messageId; QuestionGate returns cached partial events instead of duplicating work"
                onClick={() => props.onRetry?.()}
              >
                Retry now
              </button>
            </span>
          )}
        </Show>
      </div>
    </Show>
  );
}
