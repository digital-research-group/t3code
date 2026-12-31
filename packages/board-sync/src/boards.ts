// Reads whole boards for the Board page, out of what a hook key may be granted: get_board where the
// connection has it, else the open tasks (next_work) together with the held ones (team-status).

export type SessionSignal = "working" | "waiting" | "blocked" | "ended" | "holding" | "lost";

export interface BoardTaskSession {
  readonly signal: SessionSignal;
  readonly reason: string;
  readonly label: string;
  readonly since: string | null;
}

export interface BoardTask {
  readonly id: string;
  readonly title: string;
  /** The board's own word, or null where nobody set one. */
  readonly status: string | null;
  readonly url: string | null;
  readonly people: ReadonlyArray<{ readonly name: string; readonly agent: boolean }>;
  readonly priority: string | null;
  /** A UTC day, YYYY-MM-DD. */
  readonly due: string | null;
  readonly overdue: boolean;
  readonly updatedAt: string | null;
  readonly subtasks: number;
  readonly pullRequestUrl: string | null;
  readonly session: BoardTaskSession | null;
}

export interface BoardListing {
  readonly name: string | null;
  /** The board's stages, in its own order. */
  readonly stages: ReadonlyArray<string>;
  readonly tasks: ReadonlyArray<BoardTask>;
  /** Tasks the connection may not see, or that did not fit. */
  readonly more: number;
}

export interface HeldTask extends BoardTask {
  readonly key: string;
  readonly boardId: string;
  readonly boardName: string | null;
  readonly remote: string | null;
}

export interface SyncedBoard {
  readonly id: string;
  readonly remotes: ReadonlyArray<string>;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const REMOTE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const DAY = /^\d{4}-\d\d-\d\d$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const PULL_REQUEST = /https:\/\/[\w.-]+\/[\w./-]+\/(?:pull|pull-requests|merge_requests)\/\d+/;
// Control characters, and the ones that hide or turn text.
const HIDDEN =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const MAX_TASKS = 500;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const matching = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value) ? value : null;
const words = (value: unknown, max: number) => {
  if (typeof value !== "string") return null;
  const text = value.replace(HIDDEN, " ").replace(/ +/g, " ").trim();
  return text === "" ? null : [...text].slice(0, max).join("");
};
const count = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;

/** Every board some project is turned on for, with the repositories it is turned on for. */
export function syncedBoards(settings: Record<string, unknown>): ReadonlyArray<SyncedBoard> {
  const boards = new Map<string, Set<string>>();
  const places = [settings, ...Object.values(record(settings.profiles)).map(record)];
  for (const place of places) {
    for (const [project, value] of Object.entries(record(place.projects))) {
      const entry = record(value);
      const id = matching(entry.board, UUID);
      if (!entry.on || id === null) continue;
      const remotes = boards.get(id) ?? new Set();
      boards.set(id, remotes);
      const remote = matching(entry.remote, REMOTE) ?? matching(project, REMOTE);
      if (remote !== null) remotes.add(remote.toLowerCase());
    }
  }
  return [...boards].map(([id, remotes]) => ({ id, remotes: [...remotes].sort() }));
}

/** The connections in the order they are asked: the one marked for reading comes first. */
export function readingConnections(settings: Record<string, unknown>): ReadonlyArray<string> {
  const names = Object.keys(record(settings.connections)).sort();
  const first = names.filter((name) => name === settings.read);
  return [...first, ...names.filter((name) => name !== settings.read)];
}

export const taskUrl = (boardApi: string, boardId: string, taskId: string) =>
  `${new URL(boardApi).origin}/boards/${boardId}?item=${taskId}`;

/** A get_board answer. Only what a card shows is kept: a board's descriptions are never sent on. */
export function readBoardListing(data: Record<string, unknown>): BoardListing | undefined {
  if (!Array.isArray(data.items)) return undefined;
  const status = list(data.columns)
    .map(record)
    .find((column) => column.type === "status");
  const tasks = data.items.slice(0, MAX_TASKS).flatMap((value): ReadonlyArray<BoardTask> => {
    const item = record(value);
    const said = record(item.untrusted_text);
    const id = matching(item.id, UUID);
    if (id === null) return [];
    const fields = list(said.fields).map(record);
    const priority = fields.find((field) => /^priority$/i.test(String(field.title)));
    return [
      {
        id,
        title: words(said.name, 200) ?? "",
        status: words(item.status, 60),
        url: matching(item.url, /^https?:\/\//),
        people: fields
          .filter((field) => field.type === "person")
          .flatMap((field) => list(field.value).map(record))
          .flatMap((person) => {
            const name = words(person.name, 80);
            // Agent identities have no address that a person could be written to.
            return name === null ? [] : [{ name, agent: person.email === null }];
          }),
        priority: words(priority?.value, 30),
        due: matching(item.due, DAY),
        overdue: item.overdue === true,
        updatedAt: matching(item.updatedAt, TIME),
        subtasks: list(item.subitems).length,
        pullRequestUrl:
          fields
            .filter((field) => field.type === "link")
            .map((field) => PULL_REQUEST.exec(JSON.stringify(field.value) ?? "")?.[0])
            .find((url) => url !== undefined) ?? null,
        session: null,
      },
    ];
  });
  return {
    name: words(record(record(data.board).untrusted_text).name, 100),
    stages: list(record(status?.untrusted_text).options).flatMap(
      (option) => words(option, 60) ?? [],
    ),
    tasks,
    more: Math.max(0, count(data.totalItems) - tasks.length),
  };
}

/** A next_work answer: the tasks nobody holds, twenty at most. */
export function readOpenWork(
  data: Record<string, unknown>,
  urlOf: (taskId: string) => string,
): BoardListing | undefined {
  if (!Array.isArray(data.items)) return undefined;
  return {
    name: null,
    stages: list(record(data.untrusted_text).statuses).flatMap((option) => words(option, 60) ?? []),
    tasks: data.items.flatMap((value): ReadonlyArray<BoardTask> => {
      const item = record(value);
      const id = matching(item.id, UUID);
      if (id === null) return [];
      return [
        {
          id,
          title: words(record(item.untrusted_text).name, 200) ?? "",
          status: words(item.status, 60),
          url: urlOf(id),
          people: [],
          priority: words(item.priority, 30),
          due: matching(item.due, DAY),
          overdue: item.overdue === true,
          updatedAt: null,
          subtasks: 0,
          pullRequestUrl: null,
          session: null,
        },
      ];
    }),
    more: count(data.more),
  };
}

function signalOf(card: Record<string, unknown>): SessionSignal | undefined {
  switch (card.state) {
    case "working":
    case "waiting":
    case "blocked":
    case "ended":
      return card.state;
    case "no_signal":
      return "lost";
    default:
      break;
  }
  // The board's own guess, for a session that never reported.
  if (card.signal === "quiet") return "lost";
  if (card.signal === "alive") return "holding";
  return card.signal === "working" ? "working" : undefined;
}

/** The team-status answer: every held task on every board the connection can see. */
export function readHeldTasks(
  body: string,
  urlOf: (boardId: string, taskId: string) => string,
): ReadonlyArray<HeldTask> | undefined {
  let answer: Record<string, unknown>;
  try {
    answer = record(JSON.parse(body));
  } catch {
    return undefined;
  }
  if (!Array.isArray(answer.cards)) return undefined;
  return answer.cards.slice(0, MAX_TASKS).flatMap((value): ReadonlyArray<HeldTask> => {
    const card = record(value);
    const said = record(card.untrusted_text);
    const id = matching(card.itemId, UUID);
    const boardId = matching(card.boardId, UUID);
    if (id === null || boardId === null) return [];
    const holder = words(said.holder, 100);
    const signal = signalOf(card);
    return [
      {
        id,
        boardId,
        boardName: words(said.board, 100),
        key: words(card.key, 60) ?? id,
        remote: matching(card.remote, REMOTE)?.toLowerCase() ?? null,
        title: words(said.name, 200) ?? "",
        status: words(card.status, 60),
        url: urlOf(boardId, id),
        people:
          holder === null
            ? []
            : [
                {
                  name: holder.replace(/ \(agent\)$/, ""),
                  agent: holder.endsWith(" (agent)"),
                },
              ],
        priority: null,
        due: null,
        overdue: false,
        updatedAt: matching(card.lastUpdateAt, TIME),
        subtasks: 0,
        pullRequestUrl: null,
        session:
          signal === undefined
            ? null
            : {
                signal,
                reason: matching(card.reason, /^[a-z_]{1,20}$/) ?? "",
                label: words(card.label, 80) ?? "",
                since: matching(card.since, TIME),
              },
      },
    ];
  });
}

/** Held tasks carry the newer word on who has a task and how its session does. */
export function withHeldTasks(
  tasks: ReadonlyArray<BoardTask>,
  held: ReadonlyArray<HeldTask>,
): ReadonlyArray<BoardTask> {
  const left = new Map(held.map((task) => [task.id, task]));
  const merged = tasks.map((task): BoardTask => {
    const now = left.get(task.id);
    if (now === undefined) return task;
    left.delete(task.id);
    return {
      ...task,
      status: now.status ?? task.status,
      people: now.people.length > 0 ? now.people : task.people,
      session: now.session,
    };
  });
  const added = [...left.values()].map(
    ({ key: _key, boardId: _boardId, boardName: _boardName, remote: _remote, ...task }) => task,
  );
  return [...added, ...merged];
}
