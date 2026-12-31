import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoardListResult, BoardTask, SyncedBoard } from "@t3tools/contracts/board";
import { msg } from "gt-i18n";

import type { EnvironmentProject } from "./models.ts";

/** The stages every board shares on the page; a board's own words map onto them. */
export const BOARD_STAGES = ["todo", "progress", "blocked", "review", "done"] as const;
export type BoardStage = (typeof BOARD_STAGES)[number];

export const BOARD_STAGE_LABELS = {
  todo: msg({ context: "stage of a task on a board" })`To do`,
  progress: msg({ context: "stage of a task on a board" })`In progress`,
  blocked: msg({ context: "stage of a task on a board" })`Blocked`,
  review: msg({ context: "stage of a task on a board" })`In review`,
  done: msg({ context: "stage of a task on a board" })`Done`,
};

/** "Pending" says nothing about which side is waited for. Change it here if it means to do. */
const PENDING_STAGE: BoardStage = "review";

const STAGE_OF_WORD: Record<string, BoardStage | "hidden"> = {
  "working on it": "progress",
  "in progress": "progress",
  doing: "progress",
  stuck: "blocked",
  blocked: "blocked",
  "on hold": "blocked",
  "needs owner": "blocked",
  pending: PENDING_STAGE,
  qa: "review",
  review: "review",
  "in review": "review",
  done: "done",
  complete: "done",
  completed: "done",
  closed: "done",
  cancelled: "hidden",
  canceled: "hidden",
};

/** A word nobody mapped counts as to do, so its tasks are never lost from sight. */
export function boardStageOf(status: string | null): BoardStage | "hidden" {
  const word = (status ?? "")
    .toLowerCase()
    .replace(/[-_\s]+/g, " ")
    .trim();
  return Object.hasOwn(STAGE_OF_WORD, word) ? STAGE_OF_WORD[word]! : "todo";
}

/** Whether a person has to do something before the task can go on. */
export function taskNeedsPerson(task: BoardTask): boolean {
  const stage = boardStageOf(task.status);
  if (stage === "done" || stage === "hidden") return false;
  if (stage === "blocked" || task.overdue) return true;
  const session = task.session;
  if (session === null) return false;
  return (
    session.signal === "blocked" ||
    session.signal === "lost" ||
    (session.signal === "waiting" &&
      (session.reason === "permission" || session.reason === "question"))
  );
}

export interface BoardLane {
  readonly environmentId: EnvironmentId;
  readonly board: SyncedBoard;
  /** The projects of that environment which sync with the board. */
  readonly projects: ReadonlyArray<EnvironmentProject>;
  /** Tasks in the order they are shown: those that need a person, then those worked on. */
  readonly tasks: ReadonlyArray<BoardTask>;
}

const rank = (task: BoardTask) =>
  taskNeedsPerson(task) ? 0 : task.session?.signal === "working" ? 1 : task.session ? 2 : 3;

/** One lane a board. A board two environments sync with is shown once, by the one that reads it. */
export function boardLanes(
  answers: ReadonlyArray<readonly [EnvironmentId, BoardListResult]>,
  projects: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<BoardLane> {
  const lanes = new Map<string, BoardLane>();
  for (const [environmentId, { boards }] of answers) {
    for (const board of boards) {
      const known = lanes.get(board.id);
      if (known && (known.board.lost === undefined || board.lost !== undefined)) continue;
      const remotes = new Set(board.remotes);
      lanes.set(board.id, {
        environmentId,
        board,
        projects: projects.filter((project) => {
          const repository = project.repositoryIdentity;
          return (
            project.environmentId === environmentId &&
            repository?.owner !== undefined &&
            repository.name !== undefined &&
            remotes.has(`${repository.owner}/${repository.name}`.toLowerCase())
          );
        }),
        tasks: board.tasks
          .filter((task) => boardStageOf(task.status) !== "hidden")
          .sort((a, b) => rank(a) - rank(b)),
      });
    }
  }
  return [...lanes.values()].sort((a, b) => boardLaneTitle(a).localeCompare(boardLaneTitle(b)));
}

export function boardLaneTitle(lane: BoardLane): string {
  return (
    lane.projects[0]?.title ??
    lane.board.remotes[0]?.split("/")[1] ??
    lane.board.name ??
    lane.board.id
  );
}

export interface BoardColumn<Key extends string = string> {
  readonly key: Key;
  readonly tasks: ReadonlyArray<BoardTask>;
}

export function tasksByStage(
  tasks: ReadonlyArray<BoardTask>,
): ReadonlyArray<BoardColumn<BoardStage>> {
  return BOARD_STAGES.map((key) => ({
    key,
    tasks: tasks.filter((task) => boardStageOf(task.status) === key),
  }));
}

/** The board's own stages in its own order; tasks without a status come first. */
export function tasksByBoardStage(lane: BoardLane): ReadonlyArray<BoardColumn> {
  const words = [
    ...lane.board.stages,
    ...lane.tasks.flatMap((task) => (task.status === null ? [] : [task.status])),
  ];
  const stages = [...new Set(words)].filter((word) => boardStageOf(word) !== "hidden");
  const unset = lane.tasks.filter((task) => task.status === null);
  return [
    ...(unset.length > 0 ? [{ key: "", tasks: unset }] : []),
    ...stages.map((key) => ({ key, tasks: lane.tasks.filter((task) => task.status === key) })),
  ];
}

/** Who has what that is not done. Tasks nobody has are under the empty key, last. */
export function tasksByPerson(tasks: ReadonlyArray<BoardTask>): ReadonlyArray<BoardColumn> {
  const people = new Map<string, Array<BoardTask>>();
  const nobody: Array<BoardTask> = [];
  for (const task of tasks) {
    if (boardStageOf(task.status) === "done") continue;
    if (task.people.length === 0) nobody.push(task);
    for (const name of new Set(task.people.map((person) => person.name))) {
      const theirs = people.get(name);
      if (theirs) theirs.push(task);
      else people.set(name, [task]);
    }
  }
  const columns = [...people].map(([key, theirs]) => ({ key, tasks: theirs }));
  columns.sort((a, b) => a.key.localeCompare(b.key));
  return nobody.length > 0 ? [...columns, { key: "", tasks: nobody }] : columns;
}
