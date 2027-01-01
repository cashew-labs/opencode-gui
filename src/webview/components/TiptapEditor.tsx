import { createEffect, createSignal, on, onCleanup } from "solid-js";
import { createEditor, EditorContent } from "tiptap-solid";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import HardBreak from "@tiptap/extension-hard-break";
import type { JSONContent } from "@tiptap/core";
import { FileMention } from "../extensions/FileMention";
import { createFileMentionSuggestion, type MentionSources } from "../utils/mentionSuggestion";
import {
  encodeFileMentionReference,
  formatFileMentionLabel,
} from "../utils/fileMentionReference";
import "./TiptapEditor.css";

export interface TiptapEditorMethods {
  getJSON: () => JSONContent;
  setContent: (content: JSONContent | string) => void;
  clear: () => void;
  focus: () => void;
  insertFileMention: (filePath: string, startLine?: number, endLine?: number) => void;
}

export interface TiptapEditorProps {
  value: string;
  onInput: (text: string) => void;
  /**
   * Submit gesture. `modifiers` carries the keyboard state when the submit
   * came from a shortcut (e.g. Shift+Cmd+Enter queues instead of steering);
   * button/form submits pass no modifiers.
   */
  onSubmit: (modifiers?: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }) => void;
  placeholder?: string;
  disabled?: boolean;
  searchFiles: (query: string) => Promise<string[]>;
  /** @-mention candidates: skills, slash commands, and sub-agents. */
  searchMentions?: (query: string) => Promise<MentionSources>;
  onFileMentionClick?: (filePath: string) => void;
  ref?: (methods: TiptapEditorMethods) => void;
}

export function TiptapEditor(props: TiptapEditorProps) {
  const [isSuggestionActive, setIsSuggestionActive] = createSignal(false);
  let initializedEditor: ReturnType<ReturnType<typeof createEditor>> | null = null;
  let exposedEditor: ReturnType<ReturnType<typeof createEditor>> | null = null;
  let syncedValueEditor: ReturnType<ReturnType<typeof createEditor>> | null = null;

  const editor = createEditor({
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      FileMention.configure({
        suggestion: (() => {
          const baseSuggestion = createFileMentionSuggestion({
            searchFiles: props.searchFiles,
            searchMentions:
              props.searchMentions ??
              (async () => ({ skills: [], commands: [], subAgents: [] })),
          });
          
          const baseRender = baseSuggestion.render;
          
          return {
            ...baseSuggestion,
            render: () => {
              const renderer = baseRender!();
              const originalOnStart = renderer.onStart;
              const originalOnExit = renderer.onExit;
              
              return {
                ...renderer,
                onStart: (suggestionProps: any) => {
                  setIsSuggestionActive(true);
                  originalOnStart?.(suggestionProps);
                },
                onExit: (suggestionProps: any) => {
                  setIsSuggestionActive(false);
                  originalOnExit?.(suggestionProps);
                },
              };
            },
          } as any;
        })(),
      }),
    ],
    autofocus: true,
    content: props.value,
    editorProps: {
      attributes: {
        class: "tiptap-editor",
        "data-placeholder": props.placeholder || "",
        role: "textbox",
        "aria-label": "Message input",
        "aria-multiline": "true",
      },
      handleKeyDown: (view, event) => {
        // Let Tiptap handle suggestion navigation first
        // If the suggestion plugin returns true, it handled the event
        // Otherwise, we can handle our submit shortcuts
        
        // Don't handle keyboard shortcuts if suggestion dropdown is active
        if (isSuggestionActive()) {
          return false; // Let Tiptap handle it
        }

        // Shift+Enter always inserts a hard break (newline), regardless of
        // keymap or suggestion state.
        if (event.key === "Enter" && event.shiftKey && !event.metaKey && !event.ctrlKey) {
          // Shift+Enter inserts a hard break (newline) via the HardBreak
          // extension's node; the plain-Enter branch above handles submit.
          event.preventDefault();
          const { state, dispatch } = view;
          const hardBreak = state.schema.nodes.hardBreak;
          if (hardBreak) {
            dispatch(state.tr.replaceSelectionWith(hardBreak.create()));
          }
          return true;
        }

        // Cmd/Ctrl + Enter to submit; Shift+Cmd+Enter queues (the host
        // decides what queuing means while a turn runs).
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          props.onSubmit({
            shiftKey: event.shiftKey,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
          });
          return true; // Handled
        }

        // Plain Enter submits when the editor holds text (the user-reported
        // gesture: type text, press Enter). Shift+Enter still inserts a
        // newline; Enter on an empty editor does nothing so the form's
        // implicit submit is not triggered spuriously.
        if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
          const text = view.state.doc.textBetween(0, view.state.doc.content.size, "\n").trim();
          if (text.length > 0) {
            event.preventDefault();
            props.onSubmit();
            return true; // Handled
          }
        }

        return false; // Not handled, let Tiptap continue
      },
      handleClick: (_view, _pos, event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) {
          return false;
        }
        const mentionNode = target.closest('[data-type="fileMention"], .file-mention');
        if (!(mentionNode instanceof HTMLElement)) {
          return false;
        }

        const filePath = mentionNode.getAttribute("data-path");
        if (!filePath) {
          return false;
        }

        props.onFileMentionClick?.(filePath);
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
    },
    onUpdate: ({ editor }: any) => {
      const text = editor.getText();
      props.onInput(text);
    },
    editable: !props.disabled,
  });

  // Sync disabled state
  createEffect(() => {
    const currentEditor = editor();
    if (currentEditor) {
      syncedValueEditor = currentEditor;
      if (initializedEditor !== currentEditor) {
        initializedEditor = currentEditor;
        currentEditor.setEditable(!props.disabled, false);
        return;
      }

      if (currentEditor.isEditable === !props.disabled) {
        return;
      }

      currentEditor.setEditable(!props.disabled, false);
    }
  });

  // Sync external value changes without reacting to editor transactions.
  createEffect(
    on(
      () => props.value,
      (nextValue) => {
        const currentEditor = syncedValueEditor;
        if (!currentEditor) {
          return;
        }
        if (nextValue === currentEditor.getText()) {
          return;
        }
        currentEditor.commands.setContent(nextValue, false);
      },
      { defer: true }
    )
  );

  // Expose editor methods via ref
  createEffect(() => {
    const currentEditor = editor();
    if (!currentEditor || !props.ref) {
      return;
    }

    if (exposedEditor === currentEditor) {
      return;
    }
    exposedEditor = currentEditor;

    props.ref({
      getJSON: () => currentEditor.getJSON(),
      setContent: (content: JSONContent | string) => currentEditor.commands.setContent(content, false),
      clear: () => currentEditor.commands.clearContent(false),
      focus: () => currentEditor.commands.focus(),
      insertFileMention: (filePath: string, startLine?: number, endLine?: number) => {
        const normalizedPath = filePath.trim();
        if (!normalizedPath) return;
        const mentionReference = {
          filePath: normalizedPath,
          startLine,
          endLine,
        };
        const mentionId = encodeFileMentionReference(mentionReference);
        const mentionLabel = formatFileMentionLabel(mentionReference);

        const hasExistingText = currentEditor.getText().trim().length > 0;
        const content: JSONContent[] = [];
        if (hasExistingText) {
          content.push({ type: "text", text: " " });
        }
        content.push({
          type: "fileMention",
          attrs: {
            id: mentionId,
            label: mentionLabel,
          },
        });
        content.push({ type: "text", text: " " });

        currentEditor.chain().focus("end").insertContent(content).run();
      },
    });
  });

  onCleanup(() => {
    const currentEditor = editor();
    if (currentEditor) {
      currentEditor.destroy();
    }
  });

  return (
    <div class="tiptap-editor-container">
      <EditorContent editor={editor()} />
    </div>
  );
}
