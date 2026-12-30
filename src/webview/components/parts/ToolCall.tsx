import { Match, Switch, type Accessor } from "solid-js";
import type { MessagePart, Permission, Question } from "../../types";
import { ReadToolCall } from "./ReadToolCall";
import { EditToolCall } from "./EditToolCall";
import { GrepToolCall } from "./GrepToolCall";
import { GlobToolCall } from "./GlobToolCall";
import { BashToolCall } from "./BashToolCall";
import { ListToolCall } from "./ListToolCall";
import { WebfetchToolCall } from "./WebfetchToolCall";
import { TodoToolCall } from "./TodoToolCall";
import { TaskToolCall } from "./TaskToolCall";
import { QuestionToolCall } from "./QuestionToolCall";
import { GenericToolCall } from "./GenericToolCall";

interface ToolCallProps {
  part: MessagePart;
  workspaceRoot?: string;
  pendingPermissions?: Accessor<Map<string, Permission>>;
  onPermissionResponse?: (
    permissionId: string,
    response: "once" | "always" | "reject",
  ) => void;
  pendingQuestions?: Accessor<Map<string, Question>>;
  onQuestionRespond?: (requestId: string, answers: string[][]) => void;
  onQuestionCancel?: (requestId: string) => void;
  onQuestionQuit?: (requestId: string) => void;
}

export function ToolCall(props: ToolCallProps) {
  const tool = () => props.part.tool as string;

  return (
    <Switch>
      <Match when={tool() === "read"}>
        <ReadToolCall {...props} />
      </Match>
      <Match when={tool() === "edit" || tool() === "write"}>
        <EditToolCall {...props} />
      </Match>
      <Match when={tool() === "grep"}>
        <GrepToolCall {...props} />
      </Match>
      <Match when={tool() === "glob"}>
        <GlobToolCall {...props} />
      </Match>
      <Match when={tool() === "bash" || tool() === "shell"}>
        <BashToolCall {...props} />
      </Match>
      <Match when={tool() === "list"}>
        <ListToolCall {...props} />
      </Match>
      <Match when={tool() === "webfetch"}>
        <WebfetchToolCall {...props} />
      </Match>
      <Match when={tool() === "todowrite" || tool() === "todoread"}>
        <TodoToolCall {...props} />
      </Match>
      <Match when={tool() === "task"}>
        <TaskToolCall {...props} />
      </Match>
      <Match when={tool() === "question"}>
        <QuestionToolCall {...props} />
      </Match>
      <Match when={true}>
        <GenericToolCall {...props} />
      </Match>
    </Switch>
  );
}
