import {
  readBoardListing,
  readHeldTasks,
  readingConnections,
  readOpenWork,
  syncedBoards,
  taskUrl,
  withHeldTasks,
  type BoardListing,
  type HeldTask,
} from "@t3tools/board-sync/boards";
import type { BoardListResult, SyncedBoard } from "@t3tools/contracts/board";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as BoardSyncReporter from "./BoardSyncReporter.ts";

// However many clients look, the board is asked no more often than this.
const HELD_FRESH_MS = 9_000;
const LISTING_FRESH_MS = 30_000;
/** A connection without the get_board grant is asked for it again after this long. */
const GRANT_RETRY_MS = 600_000;
const PAGE_SIZE = 200;

interface HeldRead {
  readonly at: number;
  readonly tasks: ReadonlyArray<HeldTask>;
  readonly url: string;
}

interface ListingRead {
  readonly at: number;
  readonly connection: string;
  readonly listing: BoardListing;
}

/** The boards that projects sync with, read only while somebody looks at them. */
export class BoardView extends Context.Service<
  BoardView,
  { readonly list: Effect.Effect<BoardListResult> }
>()("t3/boardSync/BoardView") {}

const make = Effect.gen(function* () {
  const reporter = yield* BoardSyncReporter.BoardSyncReporter;
  const held = new Map<string, HeldRead>();
  const listings = new Map<string, ListingRead>();
  const noGrantUntil = new Map<string, number>();

  const readHeld = Effect.fnUntraced(function* (connection: string) {
    const known = held.get(connection);
    const now = yield* Clock.currentTimeMillis;
    if (known && now - known.at < HELD_FRESH_MS) return undefined;
    const answer = yield* reporter.held(connection);
    if (answer.kind !== "ok") return answer.kind === "wait" ? "asked to wait" : answer.why;
    const { body, url } = answer.data;
    const tasks = readHeldTasks(body, (board, task) => taskUrl(url, board, task));
    if (!tasks) return "not an answer from the board";
    held.set(connection, { at: yield* Clock.currentTimeMillis, tasks, url });
    return undefined;
  });

  /** Reads one board through one connection; says why when that did not work. */
  const readListing = Effect.fnUntraced(function* (board: string, connection: string) {
    const now = yield* Clock.currentTimeMillis;
    const url = held.get(connection)?.url;
    let listing: BoardListing | undefined;
    if (now >= (noGrantUntil.get(connection) ?? 0)) {
      const answer = yield* reporter.ask(connection, "get_board", {
        boardId: board,
        limit: PAGE_SIZE,
        sort: "updated",
      });
      if (answer.kind === "ok") listing = readBoardListing(answer.data);
      else if (answer.kind === "stop") noGrantUntil.set(connection, now + GRANT_RETRY_MS);
      else return answer.kind === "wait" ? "asked to wait" : answer.why;
    }
    if (!listing && url !== undefined) {
      const answer = yield* reporter.ask(connection, "next_work", { boardId: board, limit: 20 });
      if (answer.kind !== "ok") return answer.kind === "wait" ? "asked to wait" : answer.why;
      listing = readOpenWork(answer.data, (task) => taskUrl(url, board, task));
    }
    if (!listing) return "not an answer from the board";
    listings.set(board, { at: yield* Clock.currentTimeMillis, connection, listing });
    return undefined;
  });

  const readBoard = Effect.fnUntraced(function* (
    board: { readonly id: string; readonly remotes: ReadonlyArray<string> },
    connections: ReadonlyArray<string>,
    heldFailures: ReadonlyMap<string, string>,
    holders: ReadonlyMap<string, ThreadId>,
  ) {
    const known = listings.get(board.id);
    let lost: string | undefined = known ? heldFailures.get(known.connection) : undefined;
    if (!known || (yield* Clock.currentTimeMillis) - known.at >= LISTING_FRESH_MS) {
      // The connection that worked last is asked first.
      const order = known
        ? [known.connection, ...connections.filter((name) => name !== known.connection)]
        : connections;
      lost = "no connection to the board is set up";
      for (const connection of order) {
        const failure = heldFailures.get(connection) ?? (yield* readListing(board.id, connection));
        if (failure === undefined) {
          lost = undefined;
          break;
        }
        lost = failure;
      }
    }
    const read = listings.get(board.id);
    const heldRead = read && held.get(read.connection);
    const heldHere = heldRead?.tasks.filter((task) => task.boardId === board.id) ?? [];
    const threads = new Map(
      heldHere.flatMap((task) => {
        const threadId = holders.get(task.key) ?? holders.get(task.id);
        return threadId === undefined ? [] : [[task.id, threadId] as const];
      }),
    );
    return {
      id: board.id,
      name: read?.listing.name ?? heldHere[0]?.boardName ?? null,
      remotes: board.remotes,
      stages: read?.listing.stages ?? [],
      tasks: withHeldTasks(read?.listing.tasks ?? [], heldHere).map((task) => {
        const threadId = threads.get(task.id);
        return threadId === undefined ? task : { ...task, threadId };
      }),
      more: read?.listing.more ?? 0,
      readAt: read
        ? DateTime.formatIso(DateTime.makeUnsafe(Math.max(read.at, heldRead?.at ?? 0)))
        : null,
      ...(lost === undefined ? {} : { lost }),
    } satisfies SyncedBoard;
  });

  // One reader at a time: a second client gets what the first one just read.
  const reading = yield* Semaphore.make(1);
  const list = Effect.gen(function* () {
    const settings = yield* reporter.settings;
    const boards = settings ? syncedBoards(settings) : [];
    if (!settings || boards.length === 0) return { boards: [] };
    const connections = readingConnections(settings);
    const failures = new Map<string, string>();
    yield* Effect.forEach(
      connections,
      (name) =>
        Effect.map(readHeld(name), (failure) => {
          if (failure !== undefined) failures.set(name, failure);
        }),
      { concurrency: "unbounded", discard: true },
    );
    const holders = yield* reporter.holders;
    return {
      boards: yield* Effect.forEach(
        boards,
        (board) => readBoard(board, connections, failures, holders),
        { concurrency: "unbounded" },
      ),
    };
  }).pipe(reading.withPermits(1), Effect.withSpan("BoardView.list"));

  return BoardView.of({ list });
});

export const layer = Layer.effect(BoardView, make);
