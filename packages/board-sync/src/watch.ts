import * as NodeCrypto from "node:crypto";

export interface HeldCard {
  readonly card: string;
  readonly label: string;
  // What the last look showed for this card, or "" before the first look.
  readonly saw: string;
}

export type CardNews = "none" | "gone" | "askedBack" | "changed" | "comment";

export interface CardLook {
  readonly card: string;
  readonly label: string;
  readonly saw: string;
  readonly news: CardNews;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const REPLIES_AT = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?/;

// Comments by others since the session last acted: the time of the newest where the board
// gives one, else how many.
function replyMark(entry: Record<string, unknown>): number {
  if (typeof entry.repliesAt === "string") {
    const at = REPLIES_AT.exec(entry.repliesAt);
    if (at) return Number(`${at.slice(1, 7).join("")}${`${at[7] ?? ""}000`.slice(0, 3)}`);
  }
  const replies = entry.replies;
  if (typeof replies === "number" && Number.isInteger(replies) && replies >= 0) return replies;
  if (typeof replies === "string" && /^\d{1,9}$/.test(replies)) return Number(replies);
  return 0;
}

function signature(entry: Record<string, unknown> | undefined): string {
  if (!entry) return "gone";
  const status = typeof entry.status === "string" ? entry.status : "";
  const digest = NodeCrypto.createHash("sha256").update(status, "utf8").digest("hex").slice(0, 8);
  return ["held", entry.stop ? 1 : 0, digest, replyMark(entry)].join("|");
}

function newsOf(was: string, now: string): CardNews {
  if (now === "gone") return "gone";
  if (now.startsWith("held|1")) return "askedBack";
  const before = /^held\|\d\|(\w+)\|?(\d*)/.exec(was);
  if (!before) return "none";
  const [, , digest = "", mark = "0"] = now.split("|");
  if (digest !== before[1]) return "changed";
  return Number(mark) > Number(before[2] || 0) ? "comment" : "none";
}

// Compares one look at team-status with what each held card showed last time. A card missing
// from a list the board cut short (`more`) may still be held, so it is left out.
export function readLook(
  body: string,
  held: ReadonlyArray<HeldCard>,
): ReadonlyArray<CardLook> | undefined {
  let answer: Record<string, unknown> | undefined;
  try {
    answer = record(JSON.parse(body));
  } catch {
    return undefined;
  }
  const cards = answer?.cards;
  if (!answer || !Array.isArray(cards)) return undefined;

  const looks: CardLook[] = [];
  for (const mine of held) {
    const entry = cards
      .map(record)
      .find((item) => item?.key === mine.card && item.label === mine.label);
    if (!entry && answer.more) continue;
    const saw = signature(entry);
    if (saw === mine.saw) continue;
    looks.push({ card: mine.card, label: mine.label, saw, news: newsOf(mine.saw, saw) });
  }
  return looks;
}
