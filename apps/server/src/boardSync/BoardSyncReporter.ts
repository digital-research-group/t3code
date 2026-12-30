import { mayHaveLetGo, readClaim } from "@t3tools/board-sync/claim";
import {
  isBoardUrl,
  isEtag,
  listsCard,
  readHeartbeat,
  readReportSession,
  readTeamStatus,
  readToolCall,
  reportSessionArgs,
  teamStatusPath,
  toolCallBody,
  turnedOnBoards,
  type BoardAnswer,
} from "@t3tools/board-sync/protocol";
import { statusOfThread } from "@t3tools/board-sync/sessionState";
import {
  askAgain,
  dueRenewals,
  dueReports,
  holdCard,
  loadSessions,
  newSession,
  noteLooks,
  noteRenewal,
  noteReport,
  saveSessions,
  setStatus,
  takeNotices,
  watchedCards,
  type TrackedSession,
} from "@t3tools/board-sync/tracker";
import { readLook } from "@t3tools/board-sync/watch";
import { cardNotice, NOT_TURNED_ON } from "@t3tools/board-sync/words";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";

const HOOK_KEY = /^pmhk_[\w-]{20,200}$/;
const ENV_NAME = /^\w+$/;
const KEYCHAIN_ITEM = /^[\w.@ -]{1,100}$/;
const SECURITY = "/usr/bin/security";
const KEY_KEPT_MS = 600_000;
const CALL_TIMEOUT = "20 seconds";
const TICK = "30 seconds";
// The board holds a look open this long and answers at once when a card changes. One that does
// not hold it answers at once every time, and is then asked every ten seconds.
const HOLD_SECONDS = 20;
const LOOK_TIMEOUT = "28 seconds";
const LOOK_PAUSE = "10 seconds";
const HELD_AT_LEAST_MS = 2000;

interface Connection {
  readonly url: string;
  readonly key: string;
  readonly readAt: number;
}

type Settings = Record<string, unknown>;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The connection a thread reports through, from Claude Switch's settings: one bound to the
 * thread's provider instance (`"instance"`), else the one named as the connector the card was
 * claimed through, else one marked `"any"`. A connection bound to a desktop profile is never
 * guessed at.
 */
export function connectionName(
  settings: Settings,
  connector: string,
  instance: string | undefined,
): string | undefined {
  const all = record(settings.connections);
  if (!all) return undefined;
  const names = Object.keys(all)
    .filter((name) => record(all[name]) !== undefined)
    .sort();
  const bound = names.find(
    (name) => instance !== undefined && record(all[name])?.instance === instance,
  );
  if (bound !== undefined) return bound;
  const free = (name: string) => {
    const entry = record(all[name]);
    return entry !== undefined && entry.profile === undefined && entry.instance === undefined;
  };
  if (names.includes(connector) && free(connector)) return connector;
  return names.find((name) => free(name) && Boolean(record(all[name])?.any));
}

/** Sends each thread's status to the DRG board for the cards its agent claimed there. */
export class BoardSyncReporter extends Context.Service<
  BoardSyncReporter,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly flush: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/boardSync/BoardSyncReporter") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const since = yield* DateTime.now;
  const isNew = (at: DateTime.Utc) => DateTime.isGreaterThanOrEqualTo(at, since);

  const stateFile = path.join((yield* ServerConfig.ServerConfig).stateDir, "board-sync.json");
  const sessions = loadSessions(
    yield* fileSystem.readFileString(stateFile).pipe(Effect.orElseSucceed(() => "[]")),
    yield* Clock.currentTimeMillis,
  ) as Map<ThreadId, TrackedSession>;
  let saved = saveSessions(sessions);
  // Written only when a card was taken or given up, never for a status.
  const save = Effect.suspend(() => {
    const contents = saveSessions(sessions);
    if (contents === saved) return Effect.void;
    saved = contents;
    return writeFileStringAtomically({ filePath: stateFile, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("board sync: held cards could not be saved", { cause }),
      ),
    );
  });
  const instances = new Map<ThreadId, ProviderInstanceId>();
  /** Tool items already read, so a later update of the same item is not a second claim. */
  const seenItems = new Set<string>();
  const wake = yield* Queue.unbounded<ThreadId>();
  /** Threads deleted while they held a card: their last report says so. */
  const ended = new Set<ThreadId>();
  /** A Keychain lookup starts a process, so a key is kept ten minutes, or until the board refuses it. */
  const connections = new Map<string, Connection>();

  const settingsFile =
    environment.TEAM_REPORT_CONFIG ?? path.join(home, ".claude", "team-report.json");

  const readSettings = fileSystem.readFileString(settingsFile).pipe(
    Effect.map((text): Settings | undefined => {
      try {
        return record(JSON.parse(text));
      } catch {
        return undefined;
      }
    }),
    Effect.orElseSucceed(() => undefined),
  );

  // Only a key file of this user that nobody else can read is used, as the hook script does.
  const readKeyFile = Effect.fnUntraced(function* (file: string) {
    const full = file.startsWith("~/") ? path.join(home, file.slice(2)) : file;
    const info = yield* fileSystem.stat(full);
    if (info.type !== "File" || (info.mode & 0o077) !== 0) return "";
    return yield* fileSystem.readFileString(full);
  });

  // A locked Keychain asks the person and waits; the lookup is given ten seconds.
  const readKeychain = (item: string, account: unknown) =>
    processRunner
      .run({
        command: SECURITY,
        args: [
          "find-generic-password",
          "-s",
          item,
          ...(typeof account === "string" && KEYCHAIN_ITEM.test(account) ? ["-a", account] : []),
          "-w",
        ],
        timeout: "10 seconds",
        maxOutputBytes: 1024,
      })
      .pipe(Effect.map((result) => (result.code === 0 ? result.stdout : "")));

  const connection = Effect.fnUntraced(function* (name: string) {
    const now = yield* Clock.currentTimeMillis;
    const kept = connections.get(name);
    if (kept && now - kept.readAt < KEY_KEPT_MS) return kept;
    connections.delete(name);
    const settings = yield* readSettings;
    const entry = record(record(settings?.connections)?.[name]);
    if (!settings || !entry) return undefined;
    const url = typeof entry.url === "string" ? entry.url : settings.url;
    if (typeof url !== "string" || !isBoardUrl(url)) return undefined;
    const raw =
      typeof entry.env === "string" && ENV_NAME.test(entry.env)
        ? (environment[entry.env] ?? "")
        : typeof entry.file === "string"
          ? yield* readKeyFile(entry.file).pipe(Effect.orElseSucceed(() => ""))
          : typeof entry.keychain === "string" && KEYCHAIN_ITEM.test(entry.keychain)
            ? yield* readKeychain(entry.keychain, entry.account).pipe(
                Effect.orElseSucceed(() => ""),
              )
            : "";
    const key = raw.trim();
    if (!HOOK_KEY.test(key)) return undefined;
    const read = { url, key, readAt: now } satisfies Connection;
    connections.set(name, read);
    return read;
  });

  const call = Effect.fnUntraced(function* (
    name: string,
    tool: string,
    args: unknown,
  ): Effect.fn.Return<BoardAnswer<Record<string, unknown>>> {
    const target = yield* connection(name);
    if (!target) return { kind: "stop", why: "no hook key for this connection" };
    const request = HttpClientRequest.post(target.url).pipe(
      HttpClientRequest.bearerToken(target.key),
      HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
      HttpClientRequest.bodyText(toolCallBody(tool, args), "application/json"),
    );
    return yield* http.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (body) => readToolCall(response.status, body)),
      ),
      Effect.timeout(CALL_TIMEOUT),
      Effect.orElseSucceed((): BoardAnswer<Record<string, unknown>> => ({
        kind: "retry",
        why: "no connection",
      })),
    );
  });

  // A card counts only on a board some project is turned on for. The claim names the board when
  // it was made by repository; else the board is asked which of them holds the card.
  const onTurnedOnBoard = Effect.fnUntraced(function* (
    settings: Settings,
    name: string,
    claim: { readonly card: string; readonly label: string; readonly askedBoard: string },
  ) {
    const boards = turnedOnBoards(settings);
    if (boards.has(claim.askedBoard)) return "yes";
    let sure = true;
    for (const board of boards) {
      const answer = yield* call(name, "team_status", { remote: board });
      if (answer.kind !== "ok") sure = false;
      else if (listsCard(answer.data, claim.card, claim.label)) return "yes";
    }
    // A board that could not be asked leaves the answer open, and nothing is said on a guess.
    return sure ? "no" : "unknown";
  });

  // A thread already waiting for the sender is not queued again: a turn brings many events.
  const queued = new Set<ThreadId>();
  const lookAgain = (threadId: ThreadId) => {
    if (!sessions.has(threadId) || queued.has(threadId)) return Effect.void;
    queued.add(threadId);
    return Queue.offer(wake, threadId).pipe(Effect.asVoid);
  };

  // Steered into the running turn in fixed words. A thread that waits is not woken for it.
  const say = Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
    const now = yield* Clock.currentTimeMillis;
    const thread = yield* projections.getThread(threadId);
    yield* threads.sendToThread({
      projectId: thread.projectId,
      commandId: CommandId.make(`board-sync:${threadId}:${now}`),
      threadId,
      messageId: MessageId.make(`message:board-sync:${threadId}:${now}`),
      text,
      attachments: [],
      mode: "steer",
      createdBy: "system",
      creationSource: "server",
    });
  });
  const tell = (threadId: ThreadId, session: TrackedSession) => {
    const notices = takeNotices(session);
    return notices.length === 0
      ? Effect.void
      : say(threadId, notices.map(({ card, notice }) => cardNotice(card, notice)).join(" "));
  };
  // A claim the board will not show is said once, since the Claude Switch hook is quiet here.
  const sayUnreported = (threadId: ThreadId, text: string) =>
    say(threadId, text).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("board sync: the agent could not be told", { threadId, cause }),
      ),
    );

  const etags = new Map<string, string>();

  /** One look at the board for every card held through a connection. Returns how long it took. */
  const look = Effect.fnUntraced(function* (name: string) {
    const startedAt = yield* Clock.currentTimeMillis;
    const watched = [...sessions].flatMap(([threadId, session]) =>
      watchedCards(session, name).map((card) => ({ threadId, session, card })),
    );
    const target = watched.length > 0 ? yield* connection(name) : undefined;
    if (!target) return { held: false, pauseSeconds: 0 };
    const path = teamStatusPath([...new Set(watched.map(({ card }) => card.label))], HOLD_SECONDS);
    const etag = etags.get(`${name} ${path}`) ?? "";
    const request = HttpClientRequest.get(`${target.url}${path}`).pipe(
      HttpClientRequest.bearerToken(target.key),
      isEtag(etag) ? HttpClientRequest.setHeader("if-none-match", etag) : (self) => self,
    );
    const answer = yield* http.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (body) =>
          readTeamStatus({
            status: response.status,
            body,
            etag: response.headers["etag"],
            retryAfter: response.headers["retry-after"],
            sentEtag: isEtag(etag),
          }),
        ),
      ),
      Effect.timeout(LOOK_TIMEOUT),
      Effect.orElseSucceed(() => ({ kind: "retry", why: "no connection" }) as const),
    );
    const took = (yield* Clock.currentTimeMillis) - startedAt;
    if (answer.kind === "wait") return { held: false, pauseSeconds: Math.min(answer.seconds, 60) };
    if (answer.kind === "stop") connections.delete(name);
    if (answer.kind !== "ok")
      return { held: answer.kind === "same" && took >= HELD_AT_LEAST_MS, pauseSeconds: 0 };
    etags.set(`${name} ${path}`, answer.data.etag);
    const now = yield* Clock.currentTimeMillis;
    for (const [threadId, session] of sessions) {
      const mine = watchedCards(session, name);
      const looks = readLook(answer.data.body, mine) ?? [];
      const reportAgain = noteLooks(session, name, looks, now);
      if (reportAgain || session.notices.length > 0) yield* lookAgain(threadId);
    }
    return { held: took >= HELD_AT_LEAST_MS, pauseSeconds: 0 };
  });

  const watch = Effect.gen(function* () {
    const names = new Set(
      [...sessions.values()].flatMap((session) =>
        [...session.cards.values()].map((card) => card.connection),
      ),
    );
    let held = names.size > 0;
    let pauseSeconds = 0;
    for (const name of names) {
      const result = yield* look(name);
      held = held && result.held;
      pauseSeconds = Math.max(pauseSeconds, result.pauseSeconds);
    }
    if (pauseSeconds > 0) yield* Effect.sleep(`${pauseSeconds} seconds`);
    else if (!held) yield* Effect.sleep(LOOK_PAUSE);
  });

  const flush: BoardSyncReporter["Service"]["flush"] = Effect.fn("BoardSyncReporter.flush")(
    function* (threadId) {
      queued.delete(threadId);
      const session = sessions.get(threadId);
      if (!session) return;
      const shell = ended.has(threadId)
        ? null
        : yield* projections.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => undefined));
      if (shell === null) {
        ended.delete(threadId);
        setStatus(session, "ended", "");
      } else if (shell !== undefined) {
        const now = statusOfThread(shell);
        setStatus(session, now.state, now.reason);
      }
      let pause = 0;
      for (const report of dueReports(session, yield* Clock.currentTimeMillis)) {
        const held = [...session.cards.values()].find(
          (card) => card.card === report.card && card.label === report.label,
        );
        if (!held) continue;
        const answer = yield* call(held.connection, "report_session", reportSessionArgs(report));
        if (answer.kind === "wait") pause = Math.max(pause, answer.seconds);
        const outcome = noteReport(
          session,
          held.connection,
          report,
          answer.kind === "ok" ? { kind: "ok", data: readReportSession(answer.data) } : answer,
          yield* Clock.currentTimeMillis,
        );
        if (outcome === "gone" || outcome === "refused") {
          yield* Effect.logInfo("board sync: a card is no longer reported", {
            threadId,
            outcome,
            why: answer.kind === "stop" ? answer.why : undefined,
          });
        }
      }
      for (const [name, cards] of dueRenewals(session, yield* Clock.currentTimeMillis)) {
        const answer = yield* call(name, "heartbeat", { cards });
        if (answer.kind === "wait") pause = Math.max(pause, answer.seconds);
        if (answer.kind !== "ok") continue;
        noteRenewal(
          session,
          name,
          cards,
          readHeartbeat(answer.data),
          yield* Clock.currentTimeMillis,
        );
      }
      yield* tell(threadId, session).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("board sync: the agent could not be told", { threadId, cause }),
        ),
      );
      const over = session.status.state === "ended";
      if (over || (session.cards.size === 0 && session.notices.length === 0)) {
        sessions.delete(threadId);
      }
      yield* save;
      if (pause > 0) yield* Effect.sleep(`${Math.min(pause, 60)} seconds`);
    },
  );

  // Runs for every domain event, token deltas included. An event only says that a thread which
  // holds a card may have changed; the status itself is read from the thread's summary when the
  // sender gets to it. Only a claim does I/O here.
  const handle: BoardSyncReporter["Service"]["handle"] = Effect.fnUntraced(function* (event) {
    switch (event.type) {
      case "run.updated":
        instances.set(event.threadId, event.payload.providerInstanceId);
        return yield* lookAgain(event.threadId);
      case "turn-item.updated": {
        const item = event.payload;
        // Text and reasoning arrive here many times a second and change no status.
        if (item.type !== "dynamic_tool" || item.toolName === null) return;
        if (item.completedAt === null || !isNew(item.completedAt)) return;
        if (!item.toolName.startsWith("mcp__") || seenItems.has(item.id)) return;
        seenItems.add(item.id);
        const reading = readClaim(item.toolName, item.input, item.output);
        if (reading.kind === "claimed") {
          const settings = yield* readSettings;
          // No settings file: board sync was never set up on this machine, and nothing is said.
          if (!settings) return;
          const name =
            settings &&
            connectionName(settings, reading.claim.connector, instances.get(event.threadId));
          if (!name) {
            yield* Effect.logInfo("board sync: a card was claimed through no known connection", {
              threadId: event.threadId,
            });
            return yield* sayUnreported(
              event.threadId,
              cardNotice(reading.claim.card, "noConnection"),
            );
          }
          const turnedOn = yield* onTurnedOnBoard(settings, name, reading.claim);
          if (turnedOn !== "yes") {
            yield* Effect.logInfo(
              "board sync: a card was claimed on a board that is not turned on",
              { threadId: event.threadId },
            );
            if (turnedOn === "no") yield* sayUnreported(event.threadId, NOT_TURNED_ON);
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          const session = sessions.get(event.threadId) ?? newSession(now);
          sessions.set(event.threadId, session);
          holdCard(session, reading.claim, name, now);
          return yield* lookAgain(event.threadId);
        }
        const session = sessions.get(event.threadId);
        if (!session) return;
        session.ownAt = yield* Clock.currentTimeMillis;
        if (mayHaveLetGo(item.toolName, item.input) !== undefined) askAgain(session);
        return yield* lookAgain(event.threadId);
      }
      case "thread.deleted": {
        const session = sessions.get(event.threadId);
        if (session) ended.add(event.threadId);
        return yield* lookAgain(event.threadId);
      }
      case "thread.created":
      case "thread.visit-recorded":
      case "message.updated":
      case "plan.updated":
        return;
      default:
        return yield* lookAgain(event.threadId);
    }
  });

  const start: BoardSyncReporter["Service"]["start"] = Effect.fn("BoardSyncReporter.start")(
    function* () {
      const quiet = <A, E, R>(what: string, effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.catchCause((cause) => Effect.logWarning(what, { cause })));
      yield* forkParked(
        quiet(
          "board sync event stream failed",
          Stream.runForEach(engine.streamDomainEvents, handle),
        ),
      );
      // One sender for all threads, so the board's limit on reports a minute is one queue's.
      yield* forkParked(
        quiet("board sync sender failed", Effect.forever(Effect.flatMap(Queue.take(wake), flush))),
      );
      yield* forkParked(quiet("board sync watch failed", Effect.forever(watch)));
      yield* forkParked(
        quiet(
          "board sync timer failed",
          Effect.repeat(
            Effect.suspend(() =>
              Effect.forEach([...sessions.keys()], lookAgain, { discard: true }),
            ),
            Schedule.spaced(TICK),
          ),
        ),
      );
    },
  );

  return BoardSyncReporter.of({ start, handle, flush });
});

export const layer = Layer.effect(BoardSyncReporter, make);
