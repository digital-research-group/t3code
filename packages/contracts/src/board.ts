import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

/** How the session that holds a task does. `lost` is one the board no longer hears from. */
export const BoardSessionSignal = Schema.Literals([
  "working",
  "waiting",
  "blocked",
  "ended",
  "holding",
  "lost",
]);
export type BoardSessionSignal = typeof BoardSessionSignal.Type;

export const BoardTask = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The board's own word for the stage, or null where nobody set one. */
  status: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  people: Schema.Array(Schema.Struct({ name: Schema.String, agent: Schema.Boolean })),
  priority: Schema.NullOr(Schema.String),
  /** A UTC day, YYYY-MM-DD. */
  due: Schema.NullOr(Schema.String),
  overdue: Schema.Boolean,
  updatedAt: Schema.NullOr(Schema.String),
  subtasks: NonNegativeInt,
  pullRequestUrl: Schema.NullOr(Schema.String),
  session: Schema.NullOr(
    Schema.Struct({
      signal: BoardSessionSignal,
      reason: Schema.String,
      label: Schema.String,
      since: Schema.NullOr(Schema.String),
    }),
  ),
  /** The thread on this server that holds the task. */
  threadId: Schema.optionalKey(ThreadId),
});
export type BoardTask = typeof BoardTask.Type;

export const SyncedBoard = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  /** Repositories (`owner/repo`, lower case) that are turned on for this board. */
  remotes: Schema.Array(Schema.String),
  stages: Schema.Array(Schema.String),
  tasks: Schema.Array(BoardTask),
  /** Tasks left out: the connection may not read the whole board, or it is very long. */
  more: NonNegativeInt,
  /** When the board last answered; null when it has not answered since the server started. */
  readAt: Schema.NullOr(IsoDateTime),
  /** Why the last read failed. The tasks are then those of `readAt`. */
  lost: Schema.optionalKey(Schema.String),
});
export type SyncedBoard = typeof SyncedBoard.Type;

export const BoardListResult = Schema.Struct({ boards: Schema.Array(SyncedBoard) });
export type BoardListResult = typeof BoardListResult.Type;
