import type { Claim } from "./claim.ts";
import type { CardLook } from "./watch.ts";
import type { CardNotice } from "./words.ts";
import type {
  BoardAnswer,
  HeartbeatResult,
  ReportSessionArgs,
  ReportSessionResult,
} from "./protocol.ts";
import { initialStatus, type SessionStatus } from "./sessionState.ts";

// Seconds, as Claude Switch's script has them: a working session reports again every five
// minutes and renews its claims every ten, and a refused card is tried again after ten.
export const REPEAT_REPORT_MS = 300_000;
/** How long the board keeps a claim that is not renewed. */
export const CLAIM_LASTS_MS = 7_200_000;
export const RENEW_CLAIM_MS = 600_000;
export const RETRY_REFUSED_MS = 600_000;
/** One refusal may be a slip of the board's, so the first is tried again soon. */
export const FIRST_REFUSAL_MS = 30_000;
export const STALE_RETRY_MS = 60_000;
// A change on the board this soon after the agent's own call there is taken for its own.
export const OWN_CHANGE_MS = 90_000;

export interface HeldCard {
  readonly connection: string;
  readonly card: string;
  readonly label: string;
  /** The `seq` of the last report the board took, or -1. */
  sent: number;
  sentAt: number;
  renewedAt: number;
  /** The board refused this card at this time; nothing is sent until `retryAt`. */
  offAt: number | undefined;
  /** Refusals in a row. From the second on the agent has been told that the board is quiet. */
  refusals: number;
  /** What the last look at the board showed for this card. */
  saw: string;
  askedBack: boolean;
}

export interface PendingNotice {
  readonly card: string;
  readonly notice: CardNotice;
}

export interface TrackedSession {
  status: SessionStatus;
  generation: number;
  /** When the board last said it holds a newer report than this session's. */
  staleAt: number;
  seq: number;
  readonly cards: Map<string, HeldCard>;
  /** When the agent last called the board's connector itself. */
  ownAt: number;
  /** What the agent is to be told at its next working moment. */
  notices: Array<PendingNotice>;
}

export type CardOutcome = "kept" | "gone" | "refused" | "unsent";

export const cardId = (connection: string, card: string) => `${connection} ${card}`;

export function newSession(now: number): TrackedSession {
  return {
    status: initialStatus,
    generation: now,
    seq: 0,
    cards: new Map(),
    ownAt: now,
    notices: [],
    staleAt: 0,
  };
}

/** Sets the status read from the thread's summary. Returns true when it is a new one. */
export function setStatus(
  session: TrackedSession,
  state: SessionStatus["state"],
  reason: SessionStatus["reason"],
): boolean {
  if (session.status.state === state && session.status.reason === reason) return false;
  session.status = { ...session.status, state, reason };
  session.seq += 1;
  return true;
}

export function holdCard(
  session: TrackedSession,
  claim: Claim,
  connection: string,
  now: number,
): void {
  session.cards.set(cardId(connection, claim.card), {
    connection,
    card: claim.card,
    label: claim.label,
    sent: -1,
    sentAt: 0,
    renewedAt: now,
    offAt: undefined,
    refusals: 0,
    saw: "",
    askedBack: false,
  });
  session.ownAt = now;
  // Until the thread's summary is read, which the claim asks for at once.
  if (session.status.state === "") session.status = { state: "working", reason: "" };
  session.seq += 1;
}

/** Drops a card another thread of this server has claimed again under the same label. */
export function letGo(session: TrackedSession, claim: Claim, connection: string): void {
  const id = cardId(connection, claim.card);
  if (session.cards.get(id)?.label === claim.label) session.cards.delete(id);
}

const retryAt = (card: HeldCard) =>
  (card.offAt ?? 0) + (card.refusals <= 1 ? FIRST_REFUSAL_MS : RETRY_REFUSED_MS);

/** Marks every held card as unreported, for a call that may have given one back. */
export function askAgain(session: TrackedSession): void {
  if (session.cards.size > 0) session.seq += 1;
}

export function dueReports(session: TrackedSession, now: number): ReadonlyArray<ReportSessionArgs> {
  const state = session.status.state;
  if (state === "") return [];
  const live: HeldCard[] = [];
  for (const card of session.cards.values()) {
    if (card.offAt !== undefined && now >= retryAt(card)) {
      card.offAt = undefined;
      card.sent = -1;
    }
    if (card.offAt === undefined) live.push(card);
  }
  let due = live.filter((card) => card.sent < session.seq);
  if (
    due.length === 0 &&
    state === "working" &&
    live.some((card) => now - card.sentAt >= REPEAT_REPORT_MS)
  ) {
    session.seq += 1;
    due = live;
  }
  const reason = session.status.reason;
  return due.map((card) => ({
    card: card.card,
    label: card.label,
    generation: session.generation,
    seq: session.seq,
    state,
    ...(reason ? { reason } : {}),
  }));
}

export function noteReport(
  session: TrackedSession,
  connection: string,
  sent: ReportSessionArgs,
  answer: BoardAnswer<ReportSessionResult>,
  now: number,
): CardOutcome {
  const id = cardId(connection, sent.card);
  const card = session.cards.get(id);
  if (!card || card.label !== sent.label) return "unsent";
  switch (answer.kind) {
    case "ok":
      if (!answer.data.taken && !answer.data.stale) {
        session.cards.delete(id);
        // A card the agent just released or finished itself is not news to it.
        if (card.sent >= 0 && now - session.ownAt >= OWN_CHANGE_MS) {
          // A claim nobody renewed for as long as the board keeps one has simply run out.
          const ranOut = now - card.renewedAt >= CLAIM_LASTS_MS;
          session.notices.push({ card: card.card, notice: ranOut ? "expired" : "gone" });
        }
        return "gone";
      }
      // The board holds a newer report: another reporter, or a run of this thread before a
      // restart. A status that was dropped is sent once more under a newer generation, and at
      // most once a minute, so two reporters never fight over a card.
      if (
        answer.data.stale &&
        sent.seq === session.seq &&
        now - session.staleAt >= STALE_RETRY_MS
      ) {
        session.staleAt = now;
        session.generation = Math.max(now, session.generation + 1);
        session.seq += 1;
        return "unsent";
      }
      if (sent.seq > card.sent) card.sent = sent.seq;
      card.sentAt = now;
      if (card.refusals > 1) session.notices.push({ card: card.card, notice: "back" });
      card.refusals = 0;
      return "kept";
    case "stop":
      card.offAt = now;
      card.refusals += 1;
      // Said once, when the second try in a row is refused too.
      if (card.refusals === 2) session.notices.push({ card: card.card, notice: "quiet" });
      return "refused";
    default:
      return "unsent";
  }
}

/** Whether a look at the thread is due by the clock alone, with no event to ask for it. */
export function hasDue(session: TrackedSession, now: number): boolean {
  const working = session.status.state === "working";
  if (session.cards.size === 0 || (working && session.notices.length > 0)) return true;
  for (const card of session.cards.values()) {
    if (card.offAt !== undefined) {
      if (now >= retryAt(card)) return true;
    } else if (
      card.sent < session.seq ||
      (working && (now - card.sentAt >= REPEAT_REPORT_MS || now - card.renewedAt >= RENEW_CLAIM_MS))
    ) {
      return true;
    }
  }
  return false;
}

/** The cards of each connection whose claim is due for renewal, while the session works. */
export function dueRenewals(
  session: TrackedSession,
  now: number,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const byConnection = new Map<string, string[]>();
  if (session.status.state !== "working") return byConnection;
  for (const card of session.cards.values()) {
    if (card.offAt !== undefined || card.sent < 0 || now - card.renewedAt < RENEW_CLAIM_MS)
      continue;
    const list = byConnection.get(card.connection) ?? [];
    list.push(card.card);
    byConnection.set(card.connection, list);
  }
  return byConnection;
}

export function noteRenewal(
  session: TrackedSession,
  connection: string,
  cards: ReadonlyArray<string>,
  answer: HeartbeatResult,
  now: number,
): void {
  for (const key of cards) {
    const id = cardId(connection, key);
    const card = session.cards.get(id);
    if (!card) continue;
    const lost = answer.lost.get(key);
    if (lost === "taken over") {
      session.cards.delete(id);
      session.notices.push({ card: key, notice: "taken" });
      continue;
    }
    card.renewedAt = now;
    if ((answer.stop.has(key) || lost === "stopped") && !card.askedBack) {
      card.askedBack = true;
      session.notices.push({ card: key, notice: "stop" });
    }
  }
}

/** The cards of one connection the board has taken a report for, which a look can follow. */
export function watchedCards(session: TrackedSession, connection: string): ReadonlyArray<HeldCard> {
  // Only a working thread can be told what a look shows, so a waiting one costs the board
  // nothing. Waking a waiting thread for a change would start here, by dropping this line.
  if (session.status.state !== "working") return [];
  return [...session.cards.values()].filter(
    (card) => card.connection === connection && card.offAt === undefined && card.sent >= 0,
  );
}

/** Notes what a look at the board showed. Returns true when a card must be reported again. */
export function noteLooks(
  session: TrackedSession,
  connection: string,
  looks: ReadonlyArray<CardLook>,
  now: number,
): boolean {
  let reportAgain = false;
  for (const look of looks) {
    const card = session.cards.get(cardId(connection, look.card));
    if (!card || card.label !== look.label) continue;
    card.saw = look.saw;
    if (look.news === "gone") {
      // The board's answer to one more report says that it is gone, and drops the card.
      card.sent = Math.max(0, session.seq - 1);
      reportAgain = true;
    } else if (look.news === "askedBack") {
      if (!card.askedBack) {
        card.askedBack = true;
        session.notices.push({ card: card.card, notice: "stop" });
      }
    } else if (look.news === "comment") {
      session.notices.push({ card: card.card, notice: "comment" });
    } else if (look.news === "changed" && now - session.ownAt >= OWN_CHANGE_MS) {
      session.notices.push({ card: card.card, notice: "changed" });
    }
  }
  return reportAgain;
}

/** What to tell the agent now: only during a turn, so an idle thread is never woken. */
export function takeNotices(session: TrackedSession): ReadonlyArray<PendingNotice> {
  const inTurn = session.status.state === "working" && session.status.reason === "";
  if (!inTurn || session.notices.length === 0) return [];
  const notices = session.notices;
  session.notices = [];
  return notices;
}

/** Held cards outlive a server restart: without them the board would show no signal. */
export function saveSessions(sessions: ReadonlyMap<string, TrackedSession>): string {
  return JSON.stringify(
    [...sessions].map(([threadId, session]) => ({
      threadId,
      generation: session.generation,
      cards: [...session.cards.values()].map(({ connection, card, label, renewedAt }) => ({
        connection,
        card,
        label,
        renewedAt,
      })),
    })),
  );
}

// Only the cards are kept, so the file does not change with each status. A restarted server
// counts its reports from one under a newer generation, which the board takes whatever number
// the last one reached, and reports each card once more with the status read from the thread.
export function loadSessions(text: string, now: number): Map<string, TrackedSession> {
  const sessions = new Map<string, TrackedSession>();
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    return sessions;
  }
  if (!Array.isArray(saved)) return sessions;
  for (const entry of saved as ReadonlyArray<Record<string, unknown> | null>) {
    if (typeof entry?.threadId !== "string" || !Array.isArray(entry.cards)) continue;
    if (typeof entry.generation !== "number") continue;
    const session: TrackedSession = {
      status: { ...initialStatus, state: "waiting", reason: "turn" },
      generation: Math.max(now, entry.generation + 1),
      seq: 1,
      cards: new Map(),
      ownAt: now,
      notices: [],
      staleAt: 0,
    };
    for (const card of entry.cards as ReadonlyArray<Record<string, unknown> | null>) {
      if (
        typeof card?.connection !== "string" ||
        typeof card.card !== "string" ||
        typeof card.label !== "string"
      ) {
        continue;
      }
      session.cards.set(cardId(card.connection, card.card), {
        connection: card.connection,
        card: card.card,
        label: card.label,
        sent: 0,
        sentAt: 0,
        // Kept, so a claim that runs out after a restart is still known to have run out.
        renewedAt: typeof card.renewedAt === "number" ? Math.min(card.renewedAt, now) : now,
        offAt: undefined,
        refusals: 0,
        saw: "",
        askedBack: false,
      });
    }
    if (session.cards.size > 0) sessions.set(entry.threadId, session);
  }
  return sessions;
}
