import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { QuestionPrompt } from "../../src/webview/components/QuestionPrompt";
import type { Question } from "../../src/webview/types";

const initial: Question = {
  id: "request-1",
  sessionID: "session",
  questions: [
    { header: "First", question: "First question", options: [{ label: "A", description: "" }] },
    { header: "Second", question: "Second question", options: [{ label: "B", description: "" }] },
  ],
};

function Fixture() {
  const [question, setQuestion] = createSignal(initial);
  const [response, setResponse] = createSignal("");
  return <>
    <button onClick={() => setQuestion({ ...initial, id: "request-2", questions: initial.questions.slice(0, 1) })}>Replace</button>
    <button onClick={() => setQuestion({ ...initial, id: "empty", questions: [] })}>Empty</button>
    <QuestionPrompt question={question()} onRespond={(id, answers) => setResponse(JSON.stringify({ id, answers }))}
      onCancel={() => {}} onQuit={() => {}} />
    <output>{response()}</output>
  </>;
}

render(() => <Fixture />, document.getElementById("root")!);
