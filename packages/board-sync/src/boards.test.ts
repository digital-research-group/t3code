import { describe, expect, it } from "vite-plus/test";

import {
  readBoardListing,
  readHeldTasks,
  readOpenWork,
  readingConnections,
  syncedBoards,
  withHeldTasks,
} from "./boards.ts";

const BOARD = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const url = (board: string, task: string) => `https://board.test/boards/${board}?item=${task}`;

const listing = {
  board: { untrusted_text: { name: "Garden" } },
  columns: [{ type: "status", untrusted_text: { options: ["Queue", "Doing", "Done"] } }],
  totalItems: 3,
  items: [
    {
      id: TASK,
      status: "Queue",
      due: "2027-01-02",
      overdue: false,
      url: url(BOARD, TASK),
      untrusted_text: {
        name: "Water\u202e the   beds",
        description: "never sent on",
        fields: [
          { title: "Priority", type: "dropdown", value: "High" },
          { title: "Owner", type: "person", value: [{ name: "Ana", email: "ana@board.test" }] },
          { title: "PR", type: "link", value: { url: "https://github.com/acme/garden/pull/7" } },
        ],
      },
      subitems: [{}, {}],
    },
    { id: "../../etc", untrusted_text: { name: "no id" } },
  ],
};
const heldBody = (card: object) =>
  JSON.stringify({
    v: 1,
    cards: [
      {
        itemId: TASK,
        boardId: BOARD,
        key: "G-1",
        label: "main-s1",
        remote: "Acme/Garden",
        since: "2026-12-31T04:00:00.000Z",
        untrusted_text: { name: "Water the beds", board: "Garden", holder: "Ana's Claude (agent)" },
        ...card,
      },
    ],
  });

describe("boards", () => {
  it("keeps what a card shows and leaves out descriptions and addresses", () => {
    const board = readBoardListing(listing)!;
    expect(board.stages).toEqual(["Queue", "Doing", "Done"]);
    expect(board.tasks).toHaveLength(1);
    expect(board.tasks[0]).toMatchObject({
      title: "Water the beds",
      priority: "High",
      people: [{ name: "Ana", agent: false }],
      subtasks: 2,
      pullRequestUrl: "https://github.com/acme/garden/pull/7",
    });
    expect(JSON.stringify(board)).not.toMatch(/never sent on|ana@board/);
    expect(board.more).toBe(2);
  });

  it("puts the holder and its session on the listed task, once", () => {
    const held = readHeldTasks(
      heldBody({ state: "waiting", reason: "permission", status: "Doing" }),
      url,
    )!;
    const tasks = withHeldTasks(readBoardListing(listing)!.tasks, held);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      status: "Doing",
      due: "2027-01-02",
      people: [{ name: "Ana's Claude", agent: true }],
      session: { signal: "waiting", reason: "permission", label: "main-s1" },
    });
  });

  it("adds held tasks to the open ones where the whole board cannot be read", () => {
    const open = readOpenWork(
      {
        untrusted_text: { statuses: ["Queue"] },
        more: 7,
        items: [{ id: OTHER, untrusted_text: { name: "Prune" } }],
      },
      (task) => url(BOARD, task),
    )!;
    const tasks = withHeldTasks(open.tasks, readHeldTasks(heldBody({ signal: "quiet" }), url)!);
    expect(tasks.map((task) => [task.title, task.session?.signal])).toEqual([
      ["Water the beds", "lost"],
      ["Prune", undefined],
    ]);
    expect(open.more).toBe(7);
  });

  it("reads only boards that are turned on, for all profiles or for one", () => {
    const settings = {
      read: "work",
      connections: { home: {}, work: {} },
      projects: { "Acme/Garden": { on: true, board: BOARD }, off: { on: false, board: OTHER } },
      profiles: { F: { projects: { "/src/shed": { on: true, board: BOARD, remote: "a/shed" } } } },
    };
    expect(syncedBoards(settings)).toEqual([{ id: BOARD, remotes: ["a/shed", "acme/garden"] }]);
    expect(readingConnections(settings)).toEqual(["work", "home"]);
  });
});
