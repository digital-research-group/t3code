export interface Claim {
  readonly connector: string;
  readonly card: string;
  readonly label: string;
  readonly askedBoard: string;
}

export type ClaimReading =
  | { readonly kind: "claimed"; readonly claim: Claim }
  | { readonly kind: "refused"; readonly needs: string }
  | { readonly kind: "unreadable"; readonly why: string }
  | { readonly kind: "notAClaim" };

const CLAIM_TOOL = /^mcp__(.+?)__(items|take_next|claim_item)$/;
const RELEASE_TOOL = /^mcp__(.+?)__(items|set_status|release_item)$/;
const PLAIN_LABEL = /^[\w.:/#@-]{1,200}$/;
const PLAIN_NEED = /^[\w -]{1,40}$/;
const CONTROL = /\p{C}/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// The tool's reply arrives as text, as content blocks, or wrapped, depending on the harness.
export function readToolReply(reply: unknown, depth = 0): Record<string, unknown> | undefined {
  if (reply === undefined || reply === null || depth > 3) return undefined;
  if (typeof reply === "string") {
    try {
      return record(JSON.parse(reply));
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(reply)) {
    for (const item of reply) {
      const found = readToolReply(record(item)?.text ?? item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const object = record(reply);
  if (!object) return undefined;
  if ("ok" in object) return object;
  for (const key of ["structuredContent", "content", "result"]) {
    const found = readToolReply(object[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

function claimArguments(tool: string, input: unknown): Record<string, unknown> | undefined {
  const args = record(input);
  if (!args) return undefined;
  if (tool !== "items") return args;
  const action = args.action;
  if (action !== "take_next" && action !== "claim_item") return undefined;
  return record(args.arguments);
}

export function readClaim(toolName: string, toolInput: unknown, toolReply: unknown): ClaimReading {
  const match = CLAIM_TOOL.exec(toolName);
  if (!match) return { kind: "notAClaim" };
  const [, connector = "", tool = ""] = match;
  const args = claimArguments(tool, toolInput);
  if (!args) return { kind: "notAClaim" };

  const reply = readToolReply(toolReply);
  if (!reply) return { kind: "unreadable", why: "the tool's reply could not be read" };
  if (!reply.ok) {
    const needs = ["needs", "heldBy", "empty", "claimLimit", "done"]
      .flatMap((key) => {
        const value = reply[key];
        const text =
          typeof value === "string" || typeof value === "number" || typeof value === "boolean"
            ? String(value)
            : undefined;
        return text !== undefined && PLAIN_NEED.test(text) ? [`${key} ${text}`] : [];
      })
      .join(" ");
    return { kind: "refused", needs };
  }

  const card = reply.key;
  const label = args.label ?? args.session;
  if (typeof card !== "string") return { kind: "unreadable", why: "the reply names no card" };
  if (typeof label !== "string") return { kind: "unreadable", why: "the call names no label" };
  const plainCard = card.length >= 1 && card.length <= 100 && !CONTROL.test(card);
  if (!plainCard || !PLAIN_LABEL.test(label)) {
    return { kind: "unreadable", why: "the card or the label is not a plain one" };
  }

  const askedBoard =
    typeof args.remote === "string" && args.itemId === undefined
      ? args.remote.trim().toLowerCase()
      : "";
  return { kind: "claimed", claim: { connector, card, label, askedBoard } };
}

// A status change or a release through the connector may have given the card back; the board
// is asked, because only it knows.
export function mayHaveLetGo(toolName: string, toolInput: unknown): string | undefined {
  const match = RELEASE_TOOL.exec(toolName);
  if (!match) return undefined;
  const [, connector = "", tool = ""] = match;
  const action = tool === "items" ? record(toolInput)?.action : tool;
  return action === "set_status" || action === "release_item" ? connector : undefined;
}
