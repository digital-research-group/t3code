import type { BoardTask } from "@t3tools/contracts/board";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { plural, part, T, useGT } from "gt-react";
import { BotIcon, CalendarIcon, ExternalLinkIcon, ListTreeIcon, UserIcon } from "lucide-react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { RelativeTimeLabel } from "~/components/sidebar/SidebarThreadRow";
import { cn } from "~/lib/utils";

/** How the session that has the task does, in the colours the sidebar uses for threads. */
function SessionState({ session }: { readonly session: NonNullable<BoardTask["session"]> }) {
  const gt = useGT();
  const state = (() => {
    switch (session.signal) {
      case "working":
        return { label: gt`Working`, tone: "text-info-foreground" };
      case "waiting":
        if (session.reason === "permission") {
          return { label: gt`Needs approval`, tone: "text-warning-foreground" };
        }
        if (session.reason === "question") {
          return { label: gt`Asked a question`, tone: "text-warning-foreground" };
        }
        return { label: gt`Waiting for a message`, tone: "text-muted-foreground" };
      case "blocked":
        return session.reason === "usage_limit"
          ? { label: gt`Usage limit`, tone: "text-warning-foreground" }
          : { label: gt`Stopped by an error`, tone: "text-warning-foreground" };
      case "ended":
        return { label: gt`Session ended`, tone: "text-muted-foreground" };
      case "holding":
        return { label: gt`No update yet`, tone: "text-muted-foreground" };
      case "lost":
        return { label: gt`Lost connection`, tone: "text-destructive" };
    }
  })();
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", state.tone)}>
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
      <span className="truncate">{state.label}</span>
      {session.since === null ? null : (
        <span className="shrink-0 text-muted-foreground tabular-nums">
          <RelativeTimeLabel timestamp={session.since} />
        </span>
      )}
    </span>
  );
}

const TITLE_CLASS =
  "line-clamp-3 text-sm leading-snug outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";

export function BoardTaskCard({
  task,
  environmentId,
  source,
}: {
  readonly task: BoardTask;
  readonly environmentId: EnvironmentId;
  /** The project, where cards of several boards stand together. */
  readonly source?: string;
}) {
  const gt = useGT();
  const title = task.title || gt`Untitled task`;
  return (
    <li className="group/task relative flex flex-col gap-1.5 rounded-lg border bg-card p-2.5 text-xs hover:bg-accent/40">
      {source === undefined ? null : (
        <span dir="auto" className="truncate text-muted-foreground">
          {source}
        </span>
      )}
      {task.threadId === undefined ? (
        task.url === null ? (
          <span dir="auto" className="line-clamp-3 text-sm leading-snug">
            {title}
          </span>
        ) : (
          <a href={task.url} target="_blank" rel="noreferrer" dir="auto" className={TITLE_CLASS}>
            {title}
          </a>
        )
      ) : (
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId: task.threadId }}
          dir="auto"
          className={TITLE_CLASS}
        >
          {title}
        </Link>
      )}
      {task.session === null ? null : <SessionState session={task.session} />}
      {task.people.length === 0 ? null : (
        <ul className="flex flex-col gap-0.5 text-muted-foreground">
          {task.people.map((person) => (
            <li key={person.name} className="flex min-w-0 items-center gap-1.5">
              {person.agent ? (
                <BotIcon aria-label={gt`Agent`} className="size-3.5 shrink-0" />
              ) : (
                <UserIcon aria-label={gt`Person`} className="size-3.5 shrink-0" />
              )}
              <span dir="auto" className="truncate">
                {person.name}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-muted-foreground empty:hidden">
        {task.priority === null ? null : <span>{task.priority}</span>}
        {task.due === null ? null : (
          <span
            className={cn(
              "flex items-center gap-1 tabular-nums",
              task.overdue && "text-warning-foreground",
            )}
          >
            <CalendarIcon aria-hidden className="size-3" />
            {task.overdue ? gt`Late, due ${{ day: task.due }}` : gt`Due ${{ day: task.due }}`}
          </span>
        )}
        {task.subtasks === 0 ? null : (
          <span className="flex items-center gap-1">
            <ListTreeIcon aria-hidden className="size-3" />
            {gt`${plural(
              { count: task.subtasks },
              {
                one: part`${{ count: task.subtasks }} subtask`,
                other: part`${{ count: task.subtasks }} subtasks`,
              },
            )}`}
          </span>
        )}
        {task.pullRequestUrl === null ? null : (
          <a
            href={task.pullRequestUrl}
            target="_blank"
            rel="noreferrer"
            className="relative z-1 flex items-center gap-1 hover:text-foreground"
          >
            <PullRequestGlyph.pullRequest aria-hidden className="size-3" />#
            {task.pullRequestUrl.split("/").at(-1)}
          </a>
        )}
        {task.threadId === undefined || task.url === null ? null : (
          <a
            href={task.url}
            target="_blank"
            rel="noreferrer"
            className="relative z-1 ms-auto flex items-center gap-1 hover:text-foreground"
          >
            <ExternalLinkIcon aria-hidden className="size-3" />
            <T>Open on the board</T>
          </a>
        )}
      </div>
    </li>
  );
}
