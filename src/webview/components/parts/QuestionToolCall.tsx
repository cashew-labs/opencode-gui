import { Show } from "solid-js";
import type { MessagePart, Question } from "../../types";
import { ToolCallTemplate } from "./ToolCallTemplate";
import { GenericToolIcon } from "./ToolCallIcons";
import { QuestionPrompt } from "../QuestionPrompt";
import { useQuestion } from "./ToolCallHelpers";

interface QuestionToolCallProps {
  part: MessagePart;
  pendingQuestions?: () => Map<string, Question> | undefined;
  onQuestionRespond?: (requestId: string, answers: string[][]) => void;
  onQuestionCancel?: (requestId: string) => void;
  onQuestionQuit?: (requestId: string) => void;
}

export function QuestionToolCall(props: QuestionToolCallProps) {
  const question = useQuestion(props.part, () => props.pendingQuestions?.());

  const Header = () => {
    const q = question();
    return (
      <span class="tool-header-text">
        <span class="tool-text">
          {q ? q.questions[0]?.question?.slice(0, 80) || "Agent question" : "Asking a question"}
        </span>
      </span>
    );
  };

  const QuestionBody = () => {
    const q = question();
    if (!q) return null;
    return (
      <QuestionPrompt
        question={q}
        onRespond={(id, answers) => props.onQuestionRespond?.(id, answers)}
        onCancel={(id) => props.onQuestionCancel?.(id)}
        onQuit={(id) => props.onQuestionQuit?.(id)}
      />
    );
  };

  return (
    <ToolCallTemplate
      icon={GenericToolIcon}
      header={Header}
      output={question() ? QuestionBody : undefined}
      defaultOpen={true}
      isPending={props.part.state?.status === "pending"}
    />
  );
}