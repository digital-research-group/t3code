import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoardTask, SyncedBoard } from "@t3tools/contracts/board";
import { describe, expect, it } from "vite-plus/test";

import {
  boardLanes,
  boardStageOf,
  taskNeedsPerson,
  tasksByBoardStage,
  tasksByPerson,
} from "./boardView.ts";
import type { EnvironmentProject } from "./models.ts";

const task = (id: string, over: Partial<BoardTask> = {}): BoardTask => ({
  id,
  title: id,
  status: null,
  url: null,
  people: [],
  priority: null,
  due: null,
  overdue: false,
  updatedAt: null,
  subtasks: 0,
  pullRequestUrl: null,
  session: null,
  ...over,
});
const session = (signal: "working" | "waiting" | "lost", reason = "") => ({
  signal,
  reason,
  label: "main",
  since: null,
});
const board = (tasks: ReadonlyArray<BoardTask>, over: Partial<SyncedBoard> = {}): SyncedBoard => ({
  id: "board",
  name: "Garden",
  remotes: ["acme/garden"],
  stages: ["Queue", "Doing", "Cancelled"],
  tasks,
  more: 0,
  readAt: null,
  ...over,
});
const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");

describe("boardView", () => {
  it("maps a board's own words onto the shared stages", () => {
    expect(
      [null, "Not Started", "In-progress", "Working On It", "Stuck", "QA", "Complete"].map(
        boardStageOf,
      ),
    ).toEqual(["todo", "todo", "progress", "progress", "blocked", "review", "done"]);
    expect(boardStageOf("Cancelled")).toBe("hidden");
    expect(boardStageOf("constructor")).toBe("todo");
  });

  it("asks for a person only where one can help", () => {
    expect(taskNeedsPerson(task("a", { session: session("waiting", "permission") }))).toBe(true);
    expect(taskNeedsPerson(task("a", { session: session("waiting", "turn") }))).toBe(false);
    expect(taskNeedsPerson(task("a", { session: session("lost") }))).toBe(true);
    expect(taskNeedsPerson(task("a", { status: "Done", session: session("lost") }))).toBe(false);
  });

  it("shows a board once, through the environment that can still read it", () => {
    const project = {
      environmentId: there,
      title: "My garden",
      repositoryIdentity: { owner: "Acme", name: "Garden" },
    } as unknown as EnvironmentProject;
    const lanes = boardLanes(
      [
        [here, { boards: [board([], { lost: "no connection" })] }],
        [there, { boards: [board([task("idle"), task("live", { session: session("lost") })])] }],
      ],
      [project],
    );
    expect(lanes).toHaveLength(1);
    expect(lanes[0]).toMatchObject({ environmentId: there, projects: [project] });
    expect(lanes[0]!.tasks.map(({ id }) => id)).toEqual(["live", "idle"]);
  });

  it("keeps every task in a column, also with a stage the board no longer lists", () => {
    const lane = boardLanes(
      [[here, { boards: [board([task("a"), task("b", { status: "Old" })])] }]],
      [],
    )[0]!;
    expect(tasksByBoardStage(lane).map(({ key, tasks }) => [key, tasks.length])).toEqual([
      ["", 1],
      ["Queue", 0],
      ["Doing", 0],
      ["Old", 1],
    ]);
  });

  it("lists shared tasks under each person and unclaimed ones last", () => {
    const people = [
      { name: "Zoe", agent: false },
      { name: "Ana", agent: true },
    ];
    const columns = tasksByPerson([
      task("a"),
      task("b", { people }),
      task("c", { people, status: "Done" }),
    ]);
    expect(columns.map(({ key, tasks }) => [key, tasks.length])).toEqual([
      ["Ana", 1],
      ["Zoe", 1],
      ["", 1],
    ]);
  });
});
