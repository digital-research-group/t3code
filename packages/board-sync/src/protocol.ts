// Wire rules of the DRG board's hook-key API, ported from Claude Switch's Board/team-report.

export type BoardAnswer<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "wait"; readonly seconds: number }
  | { readonly kind: "stop"; readonly why: string }
  | { readonly kind: "retry"; readonly why: string };

export type SessionState = "working" | "waiting" | "blocked" | "ended";
export type SessionReason =
  | ""
  | "turn"
  | "permission"
  | "question"
  | "interrupted"
  | "background"
  | "error"
  | "usage_limit";

export interface ReportSessionArgs {
  readonly card: string;
  readonly label: string;
  readonly generation: number;
  readonly seq: number;
  readonly state: SessionState;
  readonly reason?: SessionReason;
}

export interface ReportSessionResult {
  readonly taken: boolean;
  readonly stale: boolean;
}

export interface HeartbeatResult {
  readonly lost: ReadonlyMap<string, string>;
  readonly stop: ReadonlySet<string>;
}

const BOARD_URL = /^https:\/\/[\w.-]+(?::\d+)?\/[\w./-]*$/;
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1(?::\d+)?\/[\w./-]*$/;

export function isBoardUrl(url: string): boolean {
  return BOARD_URL.test(url) || LOOPBACK_URL.test(url);
}

export function toolCallBody(tool: string, args: unknown): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: tool, arguments: args },
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseRecord(text: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function reportSessionArgs(args: ReportSessionArgs): Record<string, unknown> {
  return {
    card: args.card,
    label: args.label,
    generation: args.generation,
    seq: args.seq,
    state: args.state,
    ...(args.reason ? { reason: args.reason } : {}),
  };
}

// 401, 403 and 404 mean the key or grant is wrong, so asking again cannot help. A JSON-RPC
// -32603 and the text "Tool call failed" are faults inside the board and are retried.
export function readToolCall(status: number, body: string): BoardAnswer<Record<string, unknown>> {
  if (status === 401 || status === 403 || status === 404) {
    return { kind: "stop", why: `refused (${status})` };
  }
  if (status !== 200) return { kind: "retry", why: `the board answered ${status}` };
  const reply = parseRecord(body);
  if (!reply) return { kind: "retry", why: "not an answer from the board" };
  const error = record(reply.error);
  if (error?.code === -32603) return { kind: "retry", why: "the board had an error" };
  if (reply.error) return { kind: "stop", why: "this connection may not do that yet" };
  const result = record(reply.result);
  if (!result || !Array.isArray(result.content)) {
    return { kind: "retry", why: "not an answer from the board" };
  }
  const first = record(result.content[0]);
  const said = typeof first?.text === "string" ? first.text : "";
  if (result.isError) {
    const limited = /^Rate limited\. waitSec: (\d+)/.exec(said);
    if (limited) return { kind: "wait", seconds: Number(limited[1]) };
    if (said === "Tool call failed") return { kind: "retry", why: "the board had an error" };
    return { kind: "stop", why: said.replace(/[^\x20-\x7e]/g, " ").slice(0, 160) };
  }
  const data = parseRecord(said);
  return data ? { kind: "ok", data } : { kind: "retry", why: "not an answer from the board" };
}

export function readReportSession(data: Record<string, unknown>): ReportSessionResult {
  return { taken: Boolean(data.ok), stale: Boolean(data.stale) };
}

export function readHeartbeat(data: Record<string, unknown>): HeartbeatResult {
  const lost = new Map<string, string>();
  if (Array.isArray(data.lost)) {
    for (const entry of data.lost) {
      const item = record(entry);
      if (typeof item?.card === "string") {
        lost.set(item.card, typeof item.why === "string" ? item.why : "");
      }
    }
  }
  const stop = new Set<string>();
  if (Array.isArray(data.stop)) {
    for (const card of data.stop) if (typeof card === "string") stop.add(card);
  }
  return { lost, stop };
}

export interface TeamStatusLook {
  readonly etag: string;
  readonly body: string;
}

export type TeamStatusAnswer = BoardAnswer<TeamStatusLook> | { readonly kind: "same" };

const ETAG = /^(?:W\/)?"[\w-]{1,80}"$/;
const MAX_LOOK_BYTES = 1_000_000;

export function isEtag(value: string): boolean {
  return ETAG.test(value);
}

// The held look: the board keeps the request open up to `holdSeconds` and answers at once when
// a card of one of these labels changes. It takes at most 20 labels.
export function teamStatusPath(labels: ReadonlyArray<string>, holdSeconds: number): string {
  if (holdSeconds <= 0 || labels.length === 0 || labels.length > 20) return "/team-status";
  const list = [...labels].sort().map((label) => encodeURIComponent(label));
  return `/team-status?wait=${holdSeconds}&label=${list.join(",")}`;
}

export function readTeamStatus(input: {
  readonly status: number;
  readonly body: string;
  readonly etag: string | undefined;
  readonly retryAfter: string | undefined;
  readonly sentEtag: boolean;
}): TeamStatusAnswer {
  const { status, body } = input;
  if (status === 304 && input.sentEtag) return { kind: "same" };
  if (status === 401 || status === 403 || status === 404) {
    return { kind: "stop", why: `refused (${status})` };
  }
  if (status === 429) {
    const seconds = /^\d{1,4}$/.test(input.retryAfter ?? "") ? Number(input.retryAfter) : 60;
    return { kind: "wait", seconds };
  }
  if (status !== 200 || body.length > MAX_LOOK_BYTES) {
    return { kind: "retry", why: `the board answered ${status}` };
  }
  const etag = input.etag !== undefined && isEtag(input.etag) ? input.etag : "";
  return { kind: "ok", data: { etag, body } };
}

// A session's own label: the branch cut to 29 characters, then a tag unique to the session.
export function sessionLabel(branch: string, tag: string): string {
  const base = branch.replace(/[^\w./#@-]+/g, "-");
  return `${(base || "session").slice(0, 29)}-${tag}`;
}

const BOARD = /^[\w./-]{1,150}$/;
const REMOTE = /^[\w.-]+\/[\w.-]+$/;

// Every board is off until a project is turned on for it in Claude Switch's settings, for all
// profiles or for one. Returns each such board's id and its repository name, lower-cased.
export function turnedOnBoards(settings: Record<string, unknown>): ReadonlySet<string> {
  const boards = new Set<string>();
  const add = (projects: unknown) => {
    for (const value of Object.values(record(projects) ?? {})) {
      const entry = record(value);
      if (!entry?.on || typeof entry.board !== "string" || !BOARD.test(entry.board)) continue;
      boards.add(entry.board.toLowerCase());
      if (typeof entry.remote === "string" && REMOTE.test(entry.remote)) {
        boards.add(entry.remote.toLowerCase());
      }
    }
  };
  add(settings.projects);
  for (const profile of Object.values(record(settings.profiles) ?? {})) {
    add(record(profile)?.projects);
  }
  return boards;
}

/** Whether a team_status answer lists this card as held under this label. */
export function listsCard(data: Record<string, unknown>, card: string, label: string): boolean {
  return (
    Array.isArray(data.cards) &&
    data.cards.some((item) => record(item)?.key === card && record(item)?.label === label)
  );
}
