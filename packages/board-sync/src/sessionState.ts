import type { SessionReason, SessionState } from "./protocol.ts";

export interface SessionStatus {
  readonly state: SessionState | "";
  readonly reason: SessionReason;
  // Who is being asked, so that only the matching tool or subagent ends the wait.
  readonly askedTool: string;
  readonly askedAgent: string;
}

export const initialStatus: SessionStatus = {
  state: "",
  reason: "",
  askedTool: "",
  askedAgent: "",
};

export type SessionEvent =
  | { readonly type: "started" }
  | { readonly type: "promptSubmitted"; readonly agent?: string }
  | { readonly type: "permissionRequested"; readonly tool: string; readonly agent?: string }
  | { readonly type: "questionAsked"; readonly agent?: string }
  | { readonly type: "toolFinished"; readonly tool: string; readonly agent?: string }
  | { readonly type: "toolBatchFinished"; readonly agent?: string }
  | { readonly type: "turnEnded"; readonly backgroundTasks: number; readonly agent?: string }
  | { readonly type: "interrupted"; readonly agent?: string }
  | { readonly type: "turnFailed"; readonly error: string; readonly agent?: string }
  | { readonly type: "ended"; readonly agent?: string };

const USAGE_LIMIT = /rate_limit|usage_limit|billing/;

function set(status: SessionStatus, state: SessionState, reason: SessionReason): SessionStatus {
  return { ...status, state, reason };
}

function wait(
  status: SessionStatus,
  reason: SessionReason,
  tool: string,
  agent: string,
): SessionStatus {
  return { state: "waiting", reason, askedTool: tool, askedAgent: agent };
}

// The same rules as Claude Switch's hook script and cloud relay, so every surface shows the
// same status for the same moment.
export function nextStatus(status: SessionStatus, event: SessionEvent): SessionStatus {
  const agent = "agent" in event ? (event.agent ?? "") : "";
  const asking =
    status.state === "waiting" && (status.reason === "permission" || status.reason === "question");

  switch (event.type) {
    case "permissionRequested":
      return wait(status, "permission", event.tool, agent);
    case "questionAsked":
      return wait(status, "question", "", agent);
    case "toolFinished": {
      if (asking) {
        const sameAgent = agent === status.askedAgent;
        const sameTool = status.askedTool === "" || status.askedTool === event.tool;
        return sameAgent && sameTool ? set(status, "working", "") : status;
      }
      const idle =
        (status.state === "waiting" && status.reason === "turn") ||
        (status.state === "working" && status.reason === "background");
      return agent === "" && idle ? set(status, "working", "") : status;
    }
    case "toolBatchFinished":
      return asking && agent === status.askedAgent ? set(status, "working", "") : status;
    default:
      break;
  }

  if (agent !== "") return status;

  switch (event.type) {
    case "started":
      return set(status, "waiting", "turn");
    case "promptSubmitted":
      return set(status, "working", "");
    case "turnEnded":
      return event.backgroundTasks > 0
        ? set(status, "working", "background")
        : set(status, "waiting", "turn");
    case "interrupted":
      return wait(status, "interrupted", "", agent);
    case "turnFailed":
      return set(status, "blocked", USAGE_LIMIT.test(event.error) ? "usage_limit" : "error");
    case "ended":
      return set(status, "ended", "");
  }
}
