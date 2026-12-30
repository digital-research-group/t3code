import type { Claim } from "./claim.ts";
import type { BoardAnswer, ReportSessionArgs, ReportSessionResult } from "./protocol.ts";
import {
  initialStatus,
  nextStatus,
  type SessionEvent,
  type SessionStatus,
} from "./sessionState.ts";

// Seconds, as Claude Switch's script has them: a working session reports again every five
// minutes and renews its claims every ten, and a refused card is tried again after ten.
export const REPEAT_REPORT_MS = 300_000;
export const RENEW_CLAIM_MS = 600_000;
export const RETRY_REFUSED_MS = 600_000;

export interface HeldCard {
  readonly connection: string;
  readonly card: string;
  readonly label: string;
  /** The `seq` of the last report the board took, or -1. */
  sent: number;
  sentAt: number;
  renewedAt: number;
  /** The board refused this card; nothing is sent until `RETRY_REFUSED_MS` has passed. */
  offAt: number | undefined;
}

export interface TrackedSession {
  status: SessionStatus;
  readonly generation: number;
  seq: number;
  readonly cards: Map<string, HeldCard>;
}

export type CardOutcome = "kept" | "gone" | "refused" | "unsent";

export const cardId = (connection: string, card: string) => `${connection} ${card}`;

export function newSession(now: number): TrackedSession {
  return { status: initialStatus, generation: now, seq: 0, cards: new Map() };
}

const isAsking = (status: SessionStatus) =>
  status.state === "waiting" && (status.reason === "permission" || status.reason === "question");

/** Returns true when the status changed, so there is something new to report. */
export function applyEvent(session: TrackedSession, event: SessionEvent): boolean {
  const next = nextStatus(session.status, event);
  const changed = next.state !== session.status.state || next.reason !== session.status.reason;
  session.status = next;
  if (changed) session.seq += 1;
  return changed;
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
  });
  // A wait for a permission or an answer, for another tool or a subagent, stands.
  if (!isAsking(session.status)) {
    session.status = { ...session.status, state: "working", reason: "" };
  }
  session.seq += 1;
}

/** Marks every held card as unreported, for a call that may have given one back. */
export function askAgain(session: TrackedSession): void {
  if (session.cards.size > 0) session.seq += 1;
}

export function dueReports(session: TrackedSession, now: number): ReadonlyArray<ReportSessionArgs> {
  const state = session.status.state;
  if (state === "") return [];
  const live: HeldCard[] = [];
  for (const card of session.cards.values()) {
    if (card.offAt !== undefined && now - card.offAt >= RETRY_REFUSED_MS) {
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
        return "gone";
      }
      if (sent.seq > card.sent) card.sent = sent.seq;
      card.sentAt = now;
      return "kept";
    case "stop":
      card.offAt = now;
      return "refused";
    default:
      return "unsent";
  }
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
  lost: ReadonlyMap<string, string>,
  now: number,
): ReadonlyArray<string> {
  const takenOver: string[] = [];
  for (const key of cards) {
    const id = cardId(connection, key);
    const card = session.cards.get(id);
    if (!card) continue;
    if (lost.get(key) === "taken over") {
      session.cards.delete(id);
      takenOver.push(key);
    } else {
      card.renewedAt = now;
    }
  }
  return takenOver;
}
