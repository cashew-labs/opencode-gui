import { SessionSwitcher, type SessionGroup } from "./SessionSwitcher";
import { NewSessionButton } from "./NewSessionButton";
import type { Session, Permission, Question } from "../types";
import type { SessionStatus } from "../state/types";

interface TopBarProps {
  sessions: SessionGroup[];
  currentSessionId: string | null;
  currentSessionTitle: string;
  sessionStatus: (sessionId: string) => SessionStatus | null;
  permissionsBySession?: () => Map<string, Permission[]>;
  questionsBySession?: () => Map<string, Question[]>;
  sessionErrors?: () => Map<string, string>;
  onRefreshStatuses?: () => void;
  onSessionSelect: (sessionId: string) => void;
  onNewSession: () => void;
  onRefreshSessions: () => Promise<void>;
}

export function TopBar(props: TopBarProps) {
  return (
    <div class="top-bar">
      <SessionSwitcher
        sessions={props.sessions}
        currentSessionId={props.currentSessionId}
        currentSessionTitle={props.currentSessionTitle}
        sessionStatus={props.sessionStatus}
        permissionsBySession={props.permissionsBySession}
        questionsBySession={props.questionsBySession}
        sessionErrors={props.sessionErrors}
        onRefreshStatuses={props.onRefreshStatuses}
        onSessionSelect={props.onSessionSelect}
        onRefreshSessions={props.onRefreshSessions}
      />
      <NewSessionButton onClick={props.onNewSession} />
    </div>
  );
}
