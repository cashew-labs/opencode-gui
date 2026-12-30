import { createSignal, createMemo, createEffect, on, For, Show } from "solid-js";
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
  // Copilot-style pagination: show one question of the chain at a time.
  const [index, setIndex] = createSignal(0);
  const total = () => q().questions.length;
  const cur = () => q().questions[index()];
  const curForm = () => forms()[index()] ?? { selected: [], custom: "" };

  let formRequestId = q().id;
  createEffect(on(() => [q().id, total()] as const, ([id, count]) => {
    if (id !== formRequestId) {
      formRequestId = id;
      setForms(emptyForms(q().questions));
      setIndex(0);
      setConfirmQuit(false);
    } else {
      setForms((prev) => Array.from({ length: count }, (_, i) => prev[i] ?? { selected: [], custom: "" }));
      setIndex((prev) => Math.min(prev, Math.max(0, count - 1)));
    }
  }));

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
      <Show when={cur()}>
      {(current) => <div class="question-prompt__item">
        <Show when={current().header}>
          <div class="question-prompt__header">{current().header}</div>
        </Show>
        <div class="question-prompt__text">{current().question}</div>

        <div class="question-prompt__options">
          <For each={current().options}>
            {(opt) => {
              const isSel = () => curForm().selected.includes(opt.label);
              return (
                <button
                  type="button"
                  class="question-option"
                  classList={{ "question-option--selected": isSel() }}
                  title={opt.description}
                  onClick={() => toggle(index(), opt.label, Boolean(current().multiple))}
                >
                  <Show when={current().multiple}>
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

        <Show when={current().custom !== false}>
          <textarea
            class="question-prompt__custom"
            rows={2}
            placeholder="Custom answer (optional) — Enter responds, Shift+Enter adds a line"
            value={curForm().custom}
            onInput={(e) => updateForm(index(), { custom: e.currentTarget.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
        </Show>
      </div>}
      </Show>

      <div class="question-prompt__actions">
        <Show when={total() > 1}>
          <div class="question-prompt__pager">
            <button
              class="question-prompt__btn"
              disabled={index() === 0}
              onClick={() => setIndex((v) => Math.max(0, v - 1))}
            >
              ‹ Previous
            </button>
            <span class="question-prompt__count">
              {index() + 1} / {total()}
            </span>
            <button
              class="question-prompt__btn"
              disabled={index() === total() - 1}
              onClick={() => setIndex((v) => Math.min(total() - 1, v + 1))}
            >
              Next ›
            </button>
          </div>
          <span class="question-prompt__count">
            {answeredCount()}/{total()} answered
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