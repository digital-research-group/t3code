import {
  BOARD_STAGE_LABELS,
  boardLanes,
  boardLaneTitle,
  taskNeedsPerson,
  tasksByBoardStage,
  tasksByPerson,
  tasksByStage,
  type BoardLane,
} from "@t3tools/client-runtime/state/board-view";
import type { BoardTask } from "@t3tools/contracts/board";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { SquareKanbanIcon } from "lucide-react";
import type { ReactNode } from "react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { RelativeTimeLabel } from "~/components/sidebar/SidebarThreadRow";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { SidebarInset } from "~/components/ui/sidebar";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useBoards } from "~/state/boards";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import type { BoardSearch } from "./boardSearch.logic";
import { BoardTaskCard } from "./BoardTaskCard";

const EVERY_BOARD = "all";
/** Just over the floor between two refreshes, so that no tick is skipped. */
const REFRESH_MS = 11_000;
const LANE_CARDS = 3;
const LANE_DONE_CARDS = 1;
const COLUMN_CARDS = 50;

function LostDot() {
  return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />;
}

function Column({
  title,
  count,
  children,
}: {
  readonly title: ReactNode;
  readonly count: number;
  readonly children: ReactNode;
}) {
  return (
    <section
      className={cn("flex shrink-0 flex-col gap-2", count === 0 ? "w-28" : "w-64 max-w-[80vw]")}
    >
      <h2 className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <span dir="auto" className="truncate">
          {title}
        </span>
        <span className="tabular-nums">{count}</span>
      </h2>
      {children}
    </section>
  );
}

function Cards({
  tasks,
  limit,
  environmentOf,
  sourceOf,
  onMore,
}: {
  readonly tasks: ReadonlyArray<BoardTask>;
  readonly limit: number;
  readonly environmentOf: (task: BoardTask) => EnvironmentId;
  readonly sourceOf?: (task: BoardTask) => string;
  /** Shows the rest; without it the count alone is said. */
  readonly onMore?: () => void;
}) {
  const gt = useGT();
  if (tasks.length === 0) return null;
  const more = gt`${{ count: Math.max(0, tasks.length - limit) }} more`;
  return (
    <>
      <ul className="flex flex-col gap-2">
        {tasks.slice(0, limit).map((task) => (
          <BoardTaskCard
            key={task.id}
            task={task}
            environmentId={environmentOf(task)}
            {...(sourceOf ? { source: sourceOf(task) } : {})}
          />
        ))}
      </ul>
      {tasks.length <= limit ? null : onMore ? (
        <Button size="xs" variant="ghost-muted" className="self-start" onClick={onMore}>
          {more}
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">{more}</p>
      )}
    </>
  );
}

/** The board's own words for a shared stage, where they are not the same. */
function OwnWords({
  label,
  tasks,
}: {
  readonly label: string;
  readonly tasks: ReadonlyArray<BoardTask>;
}) {
  const words = new Set(tasks.flatMap(({ status }) => (status === null ? [] : [status])));
  words.delete(label);
  if (words.size === 0) return null;
  return (
    <span dir="auto" className="min-w-0 truncate font-normal">
      {[...words].join(", ")}
    </span>
  );
}

function LaneState({ lane }: { readonly lane: BoardLane }) {
  const { board } = lane;
  if (board.lost !== undefined) {
    return (
      <span className="flex flex-wrap items-center gap-x-1.5 text-destructive">
        <LostDot />
        <T>Lost connection</T>
        <span className="text-muted-foreground">({board.lost})</span>
      </span>
    );
  }
  return board.readAt === null ? null : (
    <span className="text-muted-foreground">
      <T>
        Updated{" "}
        <Var>
          <RelativeTimeLabel timestamp={board.readAt} />
        </Var>
      </T>
    </span>
  );
}

export function BoardPage() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate({ from: "/board" });
  const search = useSearch({ from: "/_chat/board" });
  const { environments } = useEnvironments();
  const environmentIds = environments
    .filter((environment) => environment.serverConfig?.environment.capabilities.boards === true)
    .map((environment) => environment.environmentId);
  const boards = useBoards(environmentIds);
  useLiveRefresh(
    () => {
      if (boards.isPending) return false;
      boards.refresh();
    },
    { key: `board:${environmentIds.join()}`, intervalMs: REFRESH_MS },
  );

  const lanes = boardLanes(boards.answers, useProjects());
  const selected = lanes.find((lane) => lane.board.id === search.board);
  const shown = selected ? [selected] : lanes;
  const shownTasks = (lane: BoardLane) =>
    search.needs ? lane.tasks.filter(taskNeedsPerson) : lane.tasks;
  const needing = shown.reduce((sum, lane) => sum + lane.tasks.filter(taskNeedsPerson).length, 0);
  const hidden = shown.reduce((sum, lane) => sum + lane.board.more, 0);
  const lostCount = lanes.filter((lane) => lane.board.lost !== undefined).length;
  const laneOf = new Map(
    shown.flatMap((lane) => lane.tasks.map((task) => [task.id, lane] as const)),
  );
  const environmentOf = (task: BoardTask) => laneOf.get(task.id)!.environmentId;
  const titleOf = (task: BoardTask) => boardLaneTitle(laneOf.get(task.id)!);
  const updateSearch = (change: BoardSearch) =>
    void navigate({ search: (current) => ({ ...current, ...change }), replace: true });

  const body =
    lanes.length === 0 ? (
      boards.isPending && boards.answers.length === 0 ? (
        <p className="p-6 text-sm text-muted-foreground">
          <T>Reading the boards…</T>
        </p>
      ) : (
        <Empty>
          <EmptyMedia variant="icon">
            <SquareKanbanIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              {boards.error === null ? <T>No board is connected</T> : <T>Boards cannot be read</T>}
            </EmptyTitle>
            <EmptyDescription>
              {boards.error ?? (
                <T>
                  In Claude Switch, connect a team board and turn on board sync for a project. Its
                  tasks then show here.
                </T>
              )}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )
    ) : search.by === "person" ? (
      <div className="flex w-max gap-4 px-5 sm:px-6">
        {tasksByPerson(shown.flatMap(shownTasks)).map((column) => (
          <Column key={column.key} title={column.key || gt`Nobody yet`} count={column.tasks.length}>
            <Cards
              tasks={column.tasks}
              limit={COLUMN_CARDS}
              environmentOf={environmentOf}
              {...(selected ? {} : { sourceOf: titleOf })}
            />
          </Column>
        ))}
      </div>
    ) : selected ? (
      <div className="flex w-max gap-4 px-5 sm:px-6">
        {tasksByBoardStage({ ...selected, tasks: shownTasks(selected) }).map((column) => (
          <Column key={column.key} title={column.key || gt`No status`} count={column.tasks.length}>
            <Cards tasks={column.tasks} limit={COLUMN_CARDS} environmentOf={environmentOf} />
          </Column>
        ))}
      </div>
    ) : (
      <div className="flex w-full min-w-[66rem] flex-col gap-6 px-5 sm:px-6">
        {lanes.map((lane) => {
          const project = lane.projects[0];
          return (
            <section key={lane.board.id} className="flex flex-col gap-3 border-t pt-3">
              <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                {project ? <ProjectFavicon project={project} /> : null}
                <h2 dir="auto" className="text-sm font-medium">
                  {boardLaneTitle(lane)}
                </h2>
                {lane.board.name === null || lane.board.name === boardLaneTitle(lane) ? null : (
                  <span dir="auto" className="text-muted-foreground">
                    {lane.board.name}
                  </span>
                )}
                <LaneState lane={lane} />
              </header>
              <div className="flex gap-4">
                {tasksByStage(shownTasks(lane)).map((column) => (
                  <section
                    key={column.key}
                    className="flex max-w-80 min-w-48 flex-1 flex-col gap-2"
                  >
                    <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                      {m(BOARD_STAGE_LABELS[column.key])}
                      <span className="tabular-nums">{column.tasks.length}</span>
                      <OwnWords label={m(BOARD_STAGE_LABELS[column.key])} tasks={column.tasks} />
                    </h3>
                    <Cards
                      tasks={column.tasks}
                      limit={column.key === "done" ? LANE_DONE_CARDS : LANE_CARDS}
                      environmentOf={environmentOf}
                      onMore={() => updateSearch({ board: lane.board.id })}
                    />
                  </section>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    );

  return (
    <SidebarInset
      {...workspaceAreaProps("board", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Board breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, tasks on the team's boards">Board</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="min-w-0 flex-1" />
          {lanes.length === 0 ? null : (
            <span
              role="status"
              className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
            >
              {lostCount === 0 ? null : <LostDot />}
              <span className="truncate">
                {lostCount === 0
                  ? gt`${plural(
                      { count: lanes.length },
                      {
                        one: part`${{ count: lanes.length }} board in sync`,
                        other: part`${{ count: lanes.length }} boards in sync`,
                      },
                    )}`
                  : gt`${{ lost: lostCount }} of ${{ total: lanes.length }} boards lost connection`}
              </span>
            </span>
          )}
          <div className="[-webkit-app-region:no-drag]">
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Refresh boards`}
              onClick={boards.refresh}
              disabled={boards.isPending || environmentIds.length === 0}
            >
              <RefreshIcon size="md" refreshing={boards.isPending} />
            </Button>
          </div>
        </WorkspacePageHeader>
        {lanes.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-2 px-5 pt-4 pb-3 sm:px-6">
            <ToggleGroup
              aria-label={gt`Project`}
              value={[selected?.board.id ?? EVERY_BOARD]}
              onValueChange={([value]) => {
                if (value !== undefined) {
                  updateSearch({ board: value === EVERY_BOARD ? undefined : value });
                }
              }}
            >
              <Toggle value={EVERY_BOARD}>
                <T>All projects</T>
              </Toggle>
              {lanes.map((lane) => (
                <Toggle key={lane.board.id} value={lane.board.id}>
                  {lane.board.lost === undefined ? null : <LostDot />}
                  <span dir="auto">{boardLaneTitle(lane)}</span>
                </Toggle>
              ))}
            </ToggleGroup>
            <ToggleGroup
              aria-label={gt`Group by`}
              value={[search.by ?? "stage"]}
              onValueChange={([value]) => {
                if (value !== undefined) {
                  updateSearch({ by: value === "person" ? "person" : undefined });
                }
              }}
            >
              <Toggle value="stage">
                <T>By stage</T>
              </Toggle>
              <Toggle value="person">
                <T>By person</T>
              </Toggle>
            </ToggleGroup>
            <Toggle
              variant="outline"
              size="segmented"
              pressed={search.needs === true}
              onPressedChange={(pressed) => updateSearch({ needs: pressed ? true : undefined })}
            >
              <T>
                Needs you <Var>{needing}</Var>
              </T>
            </Toggle>
            {selected ? (
              <span className="text-xs">
                <LaneState lane={selected} />
              </span>
            ) : null}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-auto pb-8">
          {body}
          {hidden === 0 || lanes.length === 0 ? null : (
            <p className="sticky left-0 max-w-prose px-5 pt-4 text-xs text-muted-foreground sm:px-6">
              {gt`${plural(
                { count: hidden },
                {
                  one: part`${{ count: hidden }} more task is on the board but not shown here. The connection may only be allowed to read open and claimed tasks.`,
                  other: part`${{ count: hidden }} more tasks are on the board but not shown here. The connection may only be allowed to read open and claimed tasks.`,
                },
              )}`}
            </p>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
