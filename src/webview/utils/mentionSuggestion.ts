import type { SuggestionOptions } from "@tiptap/suggestion";
import { findSuggestionMatch as defaultFindSuggestionMatch } from "@tiptap/suggestion";
import { render } from "solid-js/web";
import {
  FileMentionDropdown,
  type MentionItem,
  type FileMentionDropdownRef,
} from "../components/FileMentionDropdown";

/** Candidate lists for the @-mention / slash autocomplete. */
export interface MentionSources {
  skills: Array<{ id: string; label: string; detail?: string }>;
  commands: Array<{ id: string; label: string; detail?: string }>;
  subAgents: Array<{ id: string; label: string; detail?: string }>;
}

export interface MentionSuggestionOptions {
  searchFiles: (query: string) => Promise<string[]>;
  searchMentions: (query: string) => Promise<MentionSources>;
}

let debounceTimer: number | undefined;
const DROPDOWN_PADDING = 8;
const DROPDOWN_FALLBACK_WIDTH = 300;
const DROPDOWN_FALLBACK_HEIGHT = 194;

/**
 * Build the merged mention candidate list: files first, then skills, slash
 * commands, and sub-agents. A query starting with `/` only matches commands.
 */
export function buildMentionItems(
  query: string,
  files: string[],
  mentions: MentionSources,
): MentionItem[] {
  const items: MentionItem[] = [];
  const slashOnly = query.startsWith("/");
  if (!slashOnly) {
    for (const path of files) {
      items.push({
        kind: "file",
        value: path,
        name: path.split("/").pop() || path,
        detail: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined,
      });
    }
    for (const skill of mentions.skills) {
      items.push({ kind: "skill", value: skill.id, name: skill.label, detail: skill.detail });
    }
    for (const agent of mentions.subAgents) {
      items.push({ kind: "agent", value: agent.id, name: agent.label, detail: agent.detail });
    }
  }
  for (const command of mentions.commands) {
    items.push({ kind: "command", value: command.id, name: command.label, detail: command.detail });
  }
  return items;
}

export function createFileMentionSuggestion(
  options: MentionSuggestionOptions,
): Omit<SuggestionOptions, "editor"> {
  return {
    char: "@",
    // A `/` typed at the start of the prompt also opens the autocomplete,
    // armed for slash commands (see items()).
    findSuggestionMatch: ({ char, allowSpaces, allowToIncludeChar, allowedPrefixes, startOfLine, $position }) => {
      // First try the default `@` match; when the text before the cursor
      // starts with `/`, match the slash-prefixed command instead.
      const nodeText =
        $position.nodeBefore?.isText === true ? ($position.nodeBefore.text ?? "") : "";
      const text = $position.parent.textBetween(0, $position.parentOffset, "\n");
      if (text.trimStart().startsWith("/")) {
        const match = /^\/([A-Za-z0-9_-]*)$/.exec(text);
        if (match && nodeText.length > 0) {
          return {
            range: { from: $position.pos - nodeText.length, to: $position.pos },
            query: match[1] ?? "",
            text: match[0],
          };
        }
        return null;
      }
      return defaultFindSuggestionMatch({
        char,
        allowSpaces,
        allowToIncludeChar,
        allowedPrefixes,
        startOfLine,
        $position,
      });
    },

    items: async ({ query, editor }) => {
      // Debounce the search by 200ms, like the file-only suggestion did.
      return new Promise<MentionItem[]>((resolve) => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
        }

        debounceTimer = window.setTimeout(async () => {
          try {
            // A leading `/` in the prompt arms slash-command autocomplete;
            // Tiptap still triggers on `@`, so read the doc text for the `/`.
            const text = editor.getText();
            const slashMode = text.trimStart().startsWith("/");
            const effectiveQuery = slashMode ? text.trimStart() : query;
            const [files, mentions] = await Promise.all([
              options.searchFiles(slashMode ? "" : effectiveQuery),
              options.searchMentions(effectiveQuery),
            ]);
            resolve(buildMentionItems(effectiveQuery, files, mentions));
          } catch (error) {
            resolve([]);
          }
        }, 200);
      });
    },

    render: () => {
      let container: HTMLElement | null = null;
      let dropdownRef: FileMentionDropdownRef | null = null;
      let dispose: (() => void) | null = null;
      let selectedIndex = 0;
      let items: MentionItem[] = [];
      let currentPosition = { top: 0, left: 0 };

      const getReferenceRect = (props: Parameters<NonNullable<ReturnType<NonNullable<SuggestionOptions["render"]>>["onStart"]>>[0]) => {
        const clientRect = props.clientRect?.();
        if (clientRect) {
          return clientRect;
        }

        const { view } = props.editor;
        const coords = view.coordsAtPos(props.range.to);
        return {
          top: coords.top,
          bottom: coords.bottom,
          left: coords.left,
          right: coords.left,
          width: 0,
          height: coords.bottom - coords.top,
          x: coords.left,
          y: coords.top,
          toJSON: () => ({}),
        } as DOMRect;
      };

      const getDropdownPosition = (
        props: Parameters<NonNullable<ReturnType<NonNullable<SuggestionOptions["render"]>>["onStart"]>>[0],
        dropdownElement?: HTMLDivElement | null,
      ) => {
        const reference = getReferenceRect(props);
        const dropdownWidth = dropdownElement?.offsetWidth ?? DROPDOWN_FALLBACK_WIDTH;
        const dropdownHeight = dropdownElement?.offsetHeight ?? DROPDOWN_FALLBACK_HEIGHT;

        let top = reference.bottom;
        let left = reference.left;

        const maxLeft = window.innerWidth - dropdownWidth - DROPDOWN_PADDING;
        left = Math.min(Math.max(left, DROPDOWN_PADDING), Math.max(DROPDOWN_PADDING, maxLeft));

        if (top + dropdownHeight > window.innerHeight - DROPDOWN_PADDING) {
          top = Math.max(DROPDOWN_PADDING, reference.top - dropdownHeight);
        }

        return { top, left };
      };

      const renderDropdown = (props: Parameters<NonNullable<ReturnType<NonNullable<SuggestionOptions["render"]>>["onStart"]>>[0]) => {
        if (!container) {
          return;
        }

        if (dispose) {
          dispose();
          dispose = null;
        }

        const DropdownComponent = () => {
          return FileMentionDropdown({
            items,
            selectedIndex,
            onSelect: (item) => {
              // Files insert as @path mentions; commands/skills/agents insert
              // their wire value so the host can act on it.
              props.command({ id: item.value, label: item.value });
            },
            position: currentPosition,
            ref: (ref) => {
              dropdownRef = ref;
            },
          });
        };

        dispose = render(DropdownComponent, container);
      };

      return {
        onStart: (props) => {
          items = props.items as MentionItem[];
          selectedIndex = 0;
          // Create container for dropdown
          container = document.createElement("div");
          container.id = "file-mention-dropdown-container";
          container.style.position = "fixed";
          container.style.zIndex = "10000";
          container.style.top = "0";
          container.style.left = "0";
          container.style.pointerEvents = "none"; // Allow clicks through container to dropdown
          document.body.appendChild(container);
          container.style.background = "transparent";
          container.style.border = "none";
          container.style.padding = "0";

          currentPosition = getDropdownPosition(props, dropdownRef?.getElement());
          renderDropdown(props);
        },

        onUpdate: (props) => {
          selectedIndex = 0;
          items = props.items as MentionItem[];

          if (!container) {
            // The plugin can reach onUpdate before onStart (the first async
            // items() resolution lands after a later transaction), so create
            // the dropdown container lazily here instead of dropping the
            // update.
            container = document.createElement("div");
            container.id = "file-mention-dropdown-container";
            container.style.position = "fixed";
            container.style.zIndex = "10000";
            container.style.top = "0";
            container.style.left = "0";
            container.style.pointerEvents = "none";
            document.body.appendChild(container);
            container.style.background = "transparent";
            container.style.border = "none";
            container.style.padding = "0";
          }
          currentPosition = getDropdownPosition(props, dropdownRef?.getElement());
          renderDropdown(props);
        },

        onKeyDown: (props) => {
          if (dropdownRef && dropdownRef.onKeyDown(props.event)) {
            return true;
          }
          return false;
        },

        onExit: () => {
          if (dispose) {
            dispose();
            dispose = null;
          }
          if (container) {
            if (container.parentNode) {
              document.body.removeChild(container);
            }
            container = null;
          }
          dropdownRef = null;
        },
      };
    },
  };
}