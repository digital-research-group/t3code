import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoardListResult } from "@t3tools/contracts/board";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as BoardSyncReporter from "./BoardSyncReporter.ts";
import * as BoardView from "./BoardView.ts";

const BOARD = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const OPEN = "33333333-3333-4333-8333-333333333333";
const threadId = ThreadId.make("thread:board-view");

/** A board that plays by the real one's rules: a grant it may lack, and times it does not answer. */
const board = { granted: true, down: false };

const run = (
  body: (
    list: Effect.Effect<BoardListResult>,
    asked: Array<string>,
  ) => Effect.Effect<void, never, never>,
) =>
  Effect.suspend(() => {
    board.granted = true;
    board.down = false;
    const asked: Array<string> = [];
    const retry = { kind: "retry", why: "no connection" } as const;
    const reporter = {
      settings: Effect.succeed({
        connections: { home: {} },
        projects: { "acme/garden": { on: true, board: BOARD } },
      }),
      holders: Effect.succeed(new Map([["G-1", threadId]])),
      held: () =>
        Effect.sync(() => {
          asked.push("held");
          if (board.down) return retry;
          const card = {
            itemId: TASK,
            boardId: BOARD,
            key: "G-1",
            label: "main",
            state: "working",
            untrusted_text: { name: "Water the beds", holder: "Ana's Claude (agent)" },
          };
          return {
            kind: "ok",
            data: { body: JSON.stringify({ cards: [card] }), url: "https://board.test/api" },
          } as const;
        }),
      ask: (_connection: string, tool: string) =>
        Effect.sync(() => {
          asked.push(tool);
          if (board.down) return retry;
          if (tool === "get_board" && !board.granted) {
            return { kind: "stop", why: "this connection may not do that yet" } as const;
          }
          const open = { id: OPEN, untrusted_text: { name: "Prune" } };
          const items = tool === "get_board" ? [{ id: TASK, status: "Doing" }, open] : [open];
          return { kind: "ok", data: { items, more: 4 } } as const;
        }),
    } as unknown as BoardSyncReporter.BoardSyncReporter["Service"];
    const layer = BoardView.layer.pipe(
      Layer.provide(Layer.succeed(BoardSyncReporter.BoardSyncReporter, reporter)),
    );
    return Effect.gen(function* () {
      yield* body((yield* BoardView.BoardView).list, asked);
    }).pipe(Effect.provide(layer));
  });

it.effect("links a held task to its thread, and many clients cost one read", () =>
  run((list, asked) =>
    Effect.gen(function* () {
      const answers = yield* Effect.all([list, list, list], { concurrency: "unbounded" });
      assert.deepStrictEqual(asked, ["held", "get_board"]);
      const [task, open] = answers[2]!.boards[0]!.tasks;
      assert.strictEqual(task!.threadId, threadId);
      assert.strictEqual(task!.session?.signal, "working");
      assert.isUndefined(open!.threadId);
    }),
  ),
);

it.effect("shows open and held tasks where the whole board may not be read", () =>
  run((list, asked) =>
    Effect.gen(function* () {
      board.granted = false;
      const first = (yield* list).boards[0]!;
      assert.deepStrictEqual(
        first.tasks.map(({ title }) => title),
        ["Water the beds", "Prune"],
      );
      assert.strictEqual(first.more, 4);
      assert.isUndefined(first.lost);
      yield* TestClock.adjust("31 seconds");
      yield* list;
      // The refused question is not asked again with every read.
      assert.strictEqual(asked.filter((tool) => tool === "get_board").length, 1);
    }),
  ),
);

it.effect("keeps the last tasks and says so when the board stops answering", () =>
  run((list) =>
    Effect.gen(function* () {
      const before = (yield* list).boards[0]!;
      board.down = true;
      yield* TestClock.adjust("10 seconds");
      const lost = (yield* list).boards[0]!;
      assert.strictEqual(lost.lost, "no connection");
      assert.strictEqual(lost.tasks.length, before.tasks.length);
      assert.strictEqual(lost.readAt, before.readAt);
      board.down = false;
      yield* TestClock.adjust("10 seconds");
      assert.isUndefined((yield* list).boards[0]!.lost);
    }),
  ),
);
