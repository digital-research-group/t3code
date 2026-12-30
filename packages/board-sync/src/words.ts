// What a thread's agent is told about its card. Fixed words only: a card's key is shown when it
// is a plain one, and nothing a person wrote on the board is ever passed on.

export type CardNotice =
  | "label"
  | "noConnection"
  | "back"
  | "quiet"
  | "stop"
  | "gone"
  | "expired"
  | "comment"
  | "changed"
  | "unseen"
  | "taken";

const PLAIN_CARD = /^[\w.:/#-]{1,60}$/;
const PLAIN_LABEL = /^[\w.:/#@-]{1,60}$/;

export function cardNotice(card: string, notice: CardNotice, ownLabel?: string): string {
  const x = PLAIN_CARD.test(card) ? `card ${card}` : "a card this session holds";
  switch (notice) {
    case "label":
      return ownLabel !== undefined && PLAIN_LABEL.test(ownLabel)
        ? `On the shared DRG board, ${x} was claimed under a label that is not this session's, so the board cannot show this session's work on it. Claim it again with claim_item under exactly this label: ${ownLabel}.`
        : `On the shared DRG board, somebody else holds ${x} now. Stop work on it, and do not take it again unless the person asks.`;
    case "noConnection":
      return `The settings name no connection for the connector ${x} was just claimed through, so the shared DRG board will not show this session's work on it. Say so to the person once, in one line, and carry on with what they asked.`;
    case "back":
      return `The shared DRG board takes this session's reports for ${x} again.`;
    case "quiet":
      return `The shared DRG board no longer takes this session's reports for ${x}, so it does not show what this session does. Say so to the person once, in one line, and carry on with what they asked.`;
    case "stop":
      return `On the shared DRG board, a person asked for ${x} back. Release it now with release_item and a handoff note, and do not finish it.`;
    case "gone":
      return `On the shared DRG board, this session no longer holds ${x}: a person may have closed it, moved it or given it to someone else. Read it with get_item before you go on, and do not take it again unless the person asks.`;
    case "expired":
      return `This session's claim on ${x} on the shared DRG board ran out while the session was not working, so the board no longer shows its work on it. If you go on with it, claim it again with claim_item under the label you used before; if somebody else holds it now, leave it and say so to the person.`;
    case "comment":
      return `On the shared DRG board, somebody commented on ${x}. Read the new comments with get_item before you go on.`;
    case "changed":
      return `On the shared DRG board, a person changed the status of ${x}. Read it with get_item before you go on, and follow what it says now.`;
    case "unseen":
      return "The board sync could not read which card this session just took, and the shared DRG board names none under its label, so the board may not show its work. Say so to the person once, in one line, and carry on with what they asked.";
    case "taken":
      return `On the shared DRG board, somebody else holds ${x} now. Stop work on it, and do not take it again unless the person asks.`;
  }
}

/** For a claim on a board that no project is turned on for. */
export const NOT_TURNED_ON =
  "Board sync is not turned on for the board this card is on, so the shared DRG board will not show what this session does on the card it just took. Say so to the person once, in one line, and carry on with what they asked.";

export function sessionStartNotice(label: string, boards: ReadonlyArray<string>): string {
  const names = [...boards]
    .sort()
    .map((board) => `"${board}"`)
    .join(" or ");
  return `Team status is on for the shared DRG board. When you take or claim a card there, use exactly this label: ${label}. It is this session's own; do not use the branch name alone, and never another session's label. Take cards only from the board chosen for this project: remote ${names}.`;
}
