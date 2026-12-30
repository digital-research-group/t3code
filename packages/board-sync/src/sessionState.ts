import type { SessionReason, SessionState } from "./protocol.ts";

export interface SessionStatus {
  readonly state: SessionState | "";
  readonly reason: SessionReason;
}

export const initialStatus: SessionStatus = {
  state: "",
  reason: "",
};

/** The fields of a thread's summary that say what it is doing now. */
export interface ThreadNow {
  readonly status: string;
  readonly latestRunStartedAt?: unknown;
  readonly pendingRuntimeRequest: {
    readonly kind: string;
    readonly blocking?: boolean | undefined;
  } | null;
  readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
  readonly runningSubagentCount?: number | undefined;
  readonly usageLimitResetAt?: unknown;
  readonly lastErrorClass?: string | null | undefined;
}

const ACTIVE_RUN: ReadonlyArray<string> = ["preparing", "queued", "starting", "running", "waiting"];
const QUESTION: ReadonlyArray<string> = ["user_input", "mcp-elicitation"];

// Read from the thread's summary, never rebuilt from single events: two permissions with one
// answered, a run row updated during a permission, or a queued message cancelled would each
// leave an event-built status wrong.
export function statusOfThread(
  thread: ThreadNow,
): Pick<SessionStatus, "state" | "reason"> & { readonly state: SessionState } {
  const asked = thread.pendingRuntimeRequest;
  if (asked !== null && asked.blocking !== false) {
    return {
      state: "waiting",
      reason: QUESTION.includes(asked.kind) ? "question" : "permission",
    };
  }
  if (ACTIVE_RUN.includes(thread.status)) return { state: "working", reason: "" };
  const background =
    (thread.pendingBackgroundTasks?.length ?? 0) > 0 || (thread.runningSubagentCount ?? 0) > 0;
  if (background) return { state: "working", reason: "background" };
  if (thread.status === "failed") {
    const limited =
      thread.lastErrorClass === "usage_limit" ||
      (thread.usageLimitResetAt !== undefined && thread.usageLimitResetAt !== null);
    return { state: "blocked", reason: limited ? "usage_limit" : "error" };
  }
  const stopped = thread.status === "interrupted" || thread.status === "cancelled";
  // A queued message cancelled before it started interrupted nothing.
  const started = thread.latestRunStartedAt !== undefined && thread.latestRunStartedAt !== null;
  return { state: "waiting", reason: stopped && started ? "interrupted" : "turn" };
}
