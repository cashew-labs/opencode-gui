import { createSignal, createMemo, For, Show } from "solid-js";
import type { Question, QuestionInfo } from "../types";

interface QuestionPromptProps {
  question: Question;
  onRespond: (requestId: string, answers: string[][]) => void;
  onCancel: (requestId: string) => void;
  onQuit: (requestId: string) => void;
}

interface FormState {
  selected: string[];
  custom: string;
}

function emptyForms(questions: QuestionInfo[]): FormState[] {
  return questions.map(() => ({ selected: [], custom: "" }));
}

export function QuestionPrompt(props: QuestionPromptProps) {
  const q = () => props.question;
  const [forms, setForms] = createSignal<FormState[]>(emptyForms(q().questions));
  const [confirmQuit, setConfirmQuit] = createSignal(false);

  const answers = createMemo(() =>
    q().questions.map((_, i) => {
      const parts = [...(forms()[i]?.selected ?? [])];
      const c = forms()[i]?.custom.trim();
      if (c) parts.push(c);
      return parts;
    })
  );

  const answeredCount = createMemo(() => answers().filter((a) => a.length > 0).length);
  const hasInput = createMemo(() => answeredCount() > 0);

  function updateForm(i: number, patch: Partial<FormState>) {
    setForms((prev) => prev.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  }

  function toggle(i: number, label: string, multiple: boolean) {
    setForms((prev) =>
      prev.map((f, j) => {
        if (j !== i) return f;
        const next = multiple
          ? f.selected.includes(label)
            ? f.selected.filter((x) => x !== label)
            : [...f.selected, label]
          : [label];
        return { ...f, selected: next };
      })
    );
  }

  function submit() {
    if (!hasInput()) return;
    props.onRespond(q().id, answers());
  }

  return (
    <div class="question-prompt" role="group" aria-label="Question from agent">
      <For each={q().questions}>
        {(qi, i) => {
          const form = () => forms()[i()] ?? { selected: [], custom: "" };
          return (
            <div class="question-prompt__item">
              <Show when={qi.header}>
                <div class="question-prompt__header">{qi.header}</div>
              </Show>
              <div class="question-prompt__text">{qi.question}</div>

              <div class="question-prompt__options">
                <For each={qi.options}>
                  {(opt) => {
                    const isSel = () => form().selected.includes(opt.label);
                    return (
                      <button
                        type="button"
                        class="question-option"
                        classList={{ "question-option--selected": isSel() }}
                        title={opt.description}
                        onClick={() => toggle(i(), opt.label, Boolean(qi.multiple))}
                      >
                        <Show when={qi.multiple}>
                          <span class="question-option__check">{isSel() ? "✓" : ""}</span>
                        </Show>
                        <span class="question-option__label">{opt.label}</span>
                        <Show when={opt.description}>
                          <span class="question-option__desc">{opt.description}</span>
                        </Show>
                      </button>
                    );
                  }}
                </For>
              </div>

              <Show when={qi.custom !== false}>
                <input
                  class="question-prompt__custom"
                  type="text"
                  placeholder="Additional response (optional)"
                  value={form().custom}
                  onInput={(e) => updateForm(i(), { custom: e.currentTarget.value })}
                />
              </Show>
            </div>
          );
        }}
      </For>

      <div class="question-prompt__actions">
        <Show when={q().questions.length > 1}>
          <span class="question-prompt__count">
            {answeredCount()}/{q().questions.length} answered
          </span>
        </Show>
        <button
          class="question-prompt__btn question-prompt__btn--primary"
          disabled={!hasInput()}
          onClick={submit}
        >
          Respond
        </button>
        <button
          class="question-prompt__btn"
          onClick={() => props.onCancel(q().id)}
        >
          Cancel
        </button>
        <Show
          when={confirmQuit()}
          fallback={
            <button
              class="question-prompt__btn question-prompt__btn--danger"
              onClick={() => setConfirmQuit(true)}
            >
              Quit
            </button>
          }
        >
          <button
            class="question-prompt__btn question-prompt__btn--danger"
            onClick={() => props.onQuit(q().id)}
          >
            Confirm quit
          </button>
          <button
            class="question-prompt__btn"
            onClick={() => setConfirmQuit(false)}
          >
            Keep asking
          </button>
        </Show>
      </div>
    </div>
  );
}