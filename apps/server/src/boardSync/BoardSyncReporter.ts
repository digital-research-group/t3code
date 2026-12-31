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
  cardId,
  dueRenewals,
  dueReports,
  hasDue,
  holdCard,
  letGo,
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
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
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
import { forkParked, withoutParentSpan } from "../serverActivation.ts";

const HOOK_KEY = /^pmhk_[\w-]{20,200}$/;
const ENV_NAME = /^\w+$/;
const KEYCHAIN_ITEM = /^[\w.@ -]{1,100}$/;
const SECURITY = "/usr/bin/security";
const CALL_TIMEOUT = "20 seconds";
const TICK = "30 seconds";
const RESUBSCRIBE = "5 seconds";
// The board holds a look open this long and answers at once when a card changes. One that does
// not hold it answers at once every time, and is then asked every ten seconds.
const HOLD_SECONDS = 20;
const LOOK_TIMEOUT = "28 seconds";
const LOOK_PAUSE = "10 seconds";
const HELD_AT_LEAST_MS = 2000;
const LOOKS_OFF_MS = 600_000;
/** Answers with news that may follow each other at once, before a board is taken not to hold. */
const FAST_LOOKS = 5;
/** A busy turn brings many events a second; a thread's summary is read this often at most. */
const THREAD_GAP_MS = 500;
const FIRST_RETRY_MS = 5000;
const LONGEST_RETRY_MS = 300_000;
const KEY_RETRY_MS = 60_000;
/** A claim made while the board fails is asked about again for as long as a claim lasts there. */
const CLAIM_WAIT_MS = 7_200_000;
const SEEN_ITEMS_KEPT = 500;

/** What one connection to the board is busy with. Each has its own sender and its own watcher. */
interface Line {
  readonly pending: Set<ThreadId>;
  sending: boolean;
  watching: boolean;
  /** Nothing is sent before this time: the board asked to wait, or did not answer. */
  until: number;
  failures: number;
  /** Looks have their own pause: a board that cannot hold one open still takes reports. */
  looksOffUntil: number;
  lookFailures: number;
  fastLooks: number;
  look: { readonly path: string; readonly etag: string } | undefined;
}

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
    readonly settings: Effect.Effect<Record<string, unknown> | undefined>;
    /** One question to the board, under the same key and pauses as the reports. */
    readonly ask: (
      connection: string,
      tool: string,
      args: unknown,
    ) => Effect.Effect<BoardAnswer<Record<string, unknown>>>;
    /** Every held card the connection can see, as the board's own text, and the board's address. */
    readonly held: (
      connection: string,
    ) => Effect.Effect<BoardAnswer<{ readonly body: string; readonly url: string }>>;
    /** The threads of this server that hold a card, by the card's key. */
    readonly holders: Effect.Effect<ReadonlyMap<string, ThreadId>>;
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
  const savedText = yield* fileSystem
    .readFileString(stateFile)
    .pipe(Effect.orElseSucceed(() => "[]"));
  const sessions = loadSessions(savedText, yield* Clock.currentTimeMillis) as Map<
    ThreadId,
    TrackedSession
  >;
  // What the file holds, so the newer generation a restart counts under is written with the
  // first report and the next restart counts on from it.
  let saved = savedText;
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
  /** Read when a card is claimed, so it is right after a restart too. */
  const instanceOf = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(
      Effect.map((shell) => shell?.providerInstanceId),
      Effect.orElseSucceed(() => undefined),
    );
  /** Tool items already read, so a later update of the same item is not a second claim. */
  const seenItems = new Set<string>();
  /** Threads deleted while they held a card: their last report says so. */
  const ended = new Set<ThreadId>();
  /** A Keychain lookup starts a process, so a key is kept until the board refuses it. */
  const connections = new Map<string, Connection>();
  const noKeyAt = new Map<string, number>();
  const lines = new Map<string, Line>();
  const line = (name: string) => {
    let known = lines.get(name);
    if (!known) {
      known = {
        pending: new Set(),
        sending: false,
        watching: false,
        until: 0,
        failures: 0,
        looksOffUntil: 0,
        lookFailures: 0,
        fastLooks: 0,
        look: undefined,
      };
      lines.set(name, known);
    }
    return known;
  };
  // A board that fails is asked again after 5 s, then 10, 20 and so on up to five minutes.
  const noteAnswer = (
    name: string,
    answer: { readonly kind: string; readonly seconds?: number; readonly why?: string },
    now: number,
  ) => {
    const known = line(name);
    if (answer.kind === "wait") {
      known.until = now + Math.min(answer.seconds ?? 60, 300) * 1000;
    } else if (answer.kind === "retry") {
      // Calls that fail together are one failure of the board, not several in a row.
      if (now < known.until) return;
      known.until = now + Math.min(FIRST_RETRY_MS * 2 ** known.failures, LONGEST_RETRY_MS);
      known.failures += 1;
    } else {
      known.failures = 0;
      known.until = 0;
      // A refused key may have been replaced: it is read again, but not right after a read. A tool
      // that the connection was not granted says nothing against its key.
      const kept = connections.get(name);
      const refused = answer.kind === "stop" && answer.why?.startsWith("refused (");
      if (refused && kept && now - kept.readAt >= KEY_RETRY_MS) {
        connections.delete(name);
      }
    }
  };
  /** Forks into the service's scope once it has started; before that nothing runs by itself. */
  let launch: ((effect: Effect.Effect<void>) => Effect.Effect<void>) | undefined;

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
    if (kept) return kept;
    // A key that could not be read is not looked up again for a minute: the Keychain is a process.
    if (now - (noKeyAt.get(name) ?? -KEY_RETRY_MS) < KEY_RETRY_MS) return undefined;
    noKeyAt.set(name, now);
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
    noKeyAt.delete(name);
    return read;
  });

  const call = Effect.fnUntraced(function* (
    name: string,
    tool: string,
    args: unknown,
  ): Effect.fn.Return<BoardAnswer<Record<string, unknown>>> {
    if ((yield* Clock.currentTimeMillis) < line(name).until) {
      return { kind: "retry", why: "the board is given time" };
    }
    const target = yield* connection(name);
    if (!target) return { kind: "stop", why: "no hook key for this connection" };
    const request = HttpClientRequest.post(target.url).pipe(
      HttpClientRequest.bearerToken(target.key),
      HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
      HttpClientRequest.bodyText(toolCallBody(tool, args), "application/json"),
    );
    const answer = yield* http.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (body) => readToolCall(response.status, body)),
      ),
      Effect.timeout(CALL_TIMEOUT),
      Effect.orElseSucceed((): BoardAnswer<Record<string, unknown>> => ({
        kind: "retry",
        why: "no connection",
      })),
    );
    noteAnswer(name, answer, yield* Clock.currentTimeMillis);
    return answer;
  });

  const held: BoardSyncReporter["Service"]["held"] = Effect.fnUntraced(function* (name) {
    if ((yield* Clock.currentTimeMillis) < line(name).until) {
      return { kind: "retry", why: "the board is given time" };
    }
    const target = yield* connection(name);
    if (!target) return { kind: "stop", why: "no hook key for this connection" };
    const answer = yield* http
      .execute(
        HttpClientRequest.get(`${target.url}${teamStatusPath([], 0)}`).pipe(
          HttpClientRequest.bearerToken(target.key),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (body) =>
            readTeamStatus({
              status: response.status,
              body,
              etag: undefined,
              retryAfter: response.headers["retry-after"],
              sentEtag: false,
            }),
          ),
        ),
        Effect.timeout(CALL_TIMEOUT),
        Effect.orElseSucceed(() => ({ kind: "retry", why: "no connection" }) as const),
      );
    noteAnswer(name, answer, yield* Clock.currentTimeMillis);
    if (answer.kind === "same") return { kind: "retry", why: "not an answer from the board" };
    return answer.kind === "ok"
      ? { kind: "ok", data: { body: answer.data.body, url: target.url } }
      : answer;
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
    const giveUpAt = (yield* Clock.currentTimeMillis) + CLAIM_WAIT_MS;
    while (true) {
      let refused = false;
      let failed = false;
      for (const board of boards) {
        const answer = yield* call(name, "team_status", { remote: board });
        if (answer.kind === "stop") refused = true;
        else if (answer.kind !== "ok") failed = true;
        else if (listsCard(answer.data, claim.card, claim.label)) return "yes";
      }
      const now = yield* Clock.currentTimeMillis;
      // A board that could not be asked leaves the answer open, and nothing is said on a guess.
      if (!failed || now >= giveUpAt) return refused || failed ? "unknown" : "no";
      yield* Effect.sleep(Math.max(line(name).until - now, 1000));
    }
  });

  // Steered into the running turn in fixed words. With no turn to steer the message would start
  // one, so a thread whose turn is over is told nothing. Returns whether it was told.
  const say = Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
    const now = yield* Clock.currentTimeMillis;
    const shell = yield* projections.getThreadShell(threadId);
    if (shell?.status !== "running") return false;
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
    return true;
  });
  const tell = (threadId: ThreadId, session: TrackedSession) => {
    const notices = takeNotices(session);
    if (notices.length === 0) return Effect.void;
    const text = notices.map(({ card, notice }) => cardNotice(card, notice)).join(" ");
    return say(threadId, text).pipe(
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning("board sync: the agent could not be told", { threadId, cause }),
          false,
        ),
      ),
      // What did not reach the agent is said at its next working moment.
      Effect.map((told) => void (told || session.notices.unshift(...notices))),
    );
  };
  // A claim the board will not show is said once, since the Claude Switch hook is quiet here.
  const sayUnreported = (threadId: ThreadId, text: string) =>
    say(threadId, text).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("board sync: the agent could not be told", { threadId, cause }),
      ),
    );

  /** One look at the board for every card of working threads held through a connection. */
  const look = Effect.fnUntraced(function* (name: string) {
    const known = line(name);
    const startedAt = yield* Clock.currentTimeMillis;
    const labels = new Set<string>();
    for (const session of sessions.values()) {
      for (const card of watchedCards(session, name)) labels.add(card.label);
    }
    if (labels.size === 0) return "none" as const;
    const target = yield* connection(name);
    if (!target) {
      known.looksOffUntil = startedAt + LOOKS_OFF_MS;
      return "off" as const;
    }
    const path = teamStatusPath([...labels], HOLD_SECONDS);
    const etag = known.look?.path === path ? known.look.etag : "";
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
    const now = yield* Clock.currentTimeMillis;
    const held = now - startedAt >= HELD_AT_LEAST_MS;
    if (answer.kind === "retry") {
      known.looksOffUntil =
        now + Math.min(FIRST_RETRY_MS * 2 ** known.lookFailures, LONGEST_RETRY_MS);
      known.lookFailures += 1;
      return "off" as const;
    }
    known.lookFailures = 0;
    if (answer.kind === "same") return held ? ("held" as const) : ("fast" as const);
    if (answer.kind === "wait") {
      known.looksOffUntil = now + Math.min(answer.seconds, 300) * 1000;
      return "off" as const;
    }
    if (answer.kind === "stop") {
      noteAnswer(name, answer, now);
      known.looksOffUntil = now + LOOKS_OFF_MS;
      return "off" as const;
    }
    known.look = { path, etag: answer.data.etag };
    for (const [threadId, session] of sessions) {
      const looks = readLook(answer.data.body, watchedCards(session, name)) ?? [];
      const reportAgain = noteLooks(session, name, looks, now);
      if (reportAgain || session.notices.length > 0) yield* lookAgain(threadId);
    }
    return held ? ("held" as const) : ("news" as const);
  });

  // One watcher a connection, alive only while a working thread holds a card through it, so news
  // on one board never waits for a look that another board holds open.
  const watchLine = (name: string): Effect.Effect<void> => {
    const known = line(name);
    return Effect.gen(function* () {
      while (true) {
        const wait = Math.max(known.until, known.looksOffUntil) - (yield* Clock.currentTimeMillis);
        if (wait > 0) {
          const watched = [...sessions.values()].some(
            (session) => watchedCards(session, name).length > 0,
          );
          if (!watched) return;
          yield* Effect.sleep(Math.min(wait, 30_000));
          continue;
        }
        const result = yield* look(name);
        if (result === "none") return;
        if (result === "held") known.fastLooks = 0;
        // News is followed by the next look at once. A board that answers at once every time
        // does not hold looks, and is asked every ten seconds.
        else if (result !== "news" || ++known.fastLooks > FAST_LOOKS) {
          yield* Effect.sleep(LOOK_PAUSE);
        }
      }
    }).pipe(Effect.ensuring(Effect.sync(() => void (known.watching = false))));
  };

  /** A thread's reports and renewals for the cards it holds through one connection. */
  const flushLine = Effect.fnUntraced(function* (threadId: ThreadId, name: string) {
    const session = sessions.get(threadId);
    if (!session) return;
    const shell = ended.has(threadId)
      ? null
      : yield* projections.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => undefined));
    if (shell === null) {
      setStatus(session, "ended", "");
    } else if (shell !== undefined) {
      const now = statusOfThread(shell);
      setStatus(session, now.state, now.reason);
    }
    for (const report of dueReports(session, yield* Clock.currentTimeMillis)) {
      const held = session.cards.get(cardId(name, report.card));
      if (!held || held.label !== report.label) continue;
      const answer = yield* call(name, "report_session", reportSessionArgs(report));
      const outcome = noteReport(
        session,
        name,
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
    // One renewal carries the due cards of every thread on this connection.
    const renewAt = yield* Clock.currentTimeMillis;
    const renewals = [...sessions.values()].flatMap((other) => {
      const cards = dueRenewals(other, renewAt).get(name);
      return cards ? [{ session: other, cards }] : [];
    });
    if (renewals.length > 0) {
      const cards = [...new Set(renewals.flatMap((renewal) => renewal.cards))];
      const answer = yield* call(name, "heartbeat", { cards });
      if (answer.kind === "ok") {
        const result = readHeartbeat(answer.data);
        const now = yield* Clock.currentTimeMillis;
        for (const renewal of renewals) {
          noteRenewal(renewal.session, name, renewal.cards, result, now);
          if (renewal.session !== session && renewal.session.notices.length > 0) {
            for (const [otherId, other] of sessions) {
              if (other === renewal.session) yield* lookAgain(otherId);
            }
          }
        }
      }
    }
    yield* tell(threadId, session);
    // A deleted thread is let go once every card has been told that it ended, or refuses to be.
    const owed = [...session.cards.values()].some(
      (card) => card.offAt === undefined && card.sent < session.seq,
    );
    const over = session.status.state === "ended" && !owed;
    if (over || (session.cards.size === 0 && session.notices.length === 0)) {
      sessions.delete(threadId);
      ended.delete(threadId);
      flushedAt.delete(threadId);
    }
    const known = line(name);
    if (!known.watching && launch && watchedCards(session, name).length > 0) {
      known.watching = true;
      yield* launch(watchLine(name));
    }
    yield* save;
  });

  const flushedAt = new Map<ThreadId, number>();
  // One sender a connection, so a board that does not answer holds back only its own cards, and
  // the board's limit on calls a minute is one queue's.
  const drain = (name: string): Effect.Effect<void> => {
    const known = line(name);
    return Effect.gen(function* () {
      while (known.pending.size > 0) {
        const now = yield* Clock.currentTimeMillis;
        if (known.until > now) {
          yield* Effect.sleep(known.until - now);
          continue;
        }
        // The first thread whose turn it is; one read a moment ago does not hold up the others.
        let threadId: ThreadId | undefined;
        let gap = THREAD_GAP_MS;
        for (const waiting of known.pending) {
          const left = THREAD_GAP_MS - (now - (flushedAt.get(waiting) ?? -THREAD_GAP_MS));
          if (left <= 0) {
            threadId = waiting;
            break;
          }
          gap = Math.min(gap, left);
        }
        if (threadId === undefined) {
          yield* Effect.sleep(gap);
          continue;
        }
        known.pending.delete(threadId);
        flushedAt.set(threadId, yield* Clock.currentTimeMillis);
        yield* flushLine(threadId, name).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("board sync could not report a thread", { threadId, cause }),
          ),
        );
        // What the board was given time for is sent when that time is over.
        const session = sessions.get(threadId);
        if (known.until > (yield* Clock.currentTimeMillis) && session && hasDue(session, now)) {
          known.pending.add(threadId);
        }
      }
    }).pipe(Effect.ensuring(Effect.sync(() => void (known.sending = false))));
  };

  const linesOf = (session: TrackedSession) => {
    const names = new Set<string>();
    for (const card of session.cards.values()) names.add(card.connection);
    if (names.size === 0) names.add("");
    return names;
  };

  // A thread already waiting for a sender is not queued again: a turn brings many events.
  function lookAgain(threadId: ThreadId): Effect.Effect<void> {
    const session = sessions.get(threadId);
    if (!session) return Effect.void;
    let start: Effect.Effect<void> = Effect.void;
    for (const name of linesOf(session)) {
      const known = line(name);
      known.pending.add(threadId);
      if (!known.sending && launch) {
        known.sending = true;
        start = Effect.andThen(start, launch(drain(name)));
      }
    }
    return start;
  }

  const flush: BoardSyncReporter["Service"]["flush"] = Effect.fn("BoardSyncReporter.flush")(
    function* (threadId) {
      const session = sessions.get(threadId);
      if (!session) return;
      for (const name of linesOf(session)) {
        line(name).pending.delete(threadId);
        yield* flushLine(threadId, name);
      }
    },
  );

  // Runs for every event of the reactor stream. An event only says that a thread which
  // holds a card may have changed; the status itself is read from the thread's summary when the
  // sender gets to it. Only a claim does I/O here.
  const handle: BoardSyncReporter["Service"]["handle"] = Effect.fnUntraced(function* (event) {
    switch (event.type) {
      case "run.updated":
        return yield* lookAgain(event.threadId);
      case "turn-item.updated": {
        const item = event.payload;
        // Text and reasoning arrive here many times a second and change no status.
        if (item.type !== "dynamic_tool" || item.toolName === null) return;
        if (item.completedAt === null || !isNew(item.completedAt)) return;
        if (!item.toolName.startsWith("mcp__") || seenItems.has(item.id)) return;
        seenItems.add(item.id);
        if (seenItems.size > SEEN_ITEMS_KEPT) seenItems.delete(seenItems.values().next().value!);
        const reading = readClaim(item.toolName, item.input, item.output);
        if (reading.kind === "claimed") {
          const settings = yield* readSettings;
          // No settings file: board sync was never set up on this machine, and nothing is said.
          if (!settings) return;
          const name =
            settings &&
            connectionName(settings, reading.claim.connector, yield* instanceOf(event.threadId));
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
              turnedOn === "no"
                ? "board sync: a card was claimed on a board that is not turned on"
                : "board sync: the board could not be asked about a claimed card",
              { threadId: event.threadId },
            );
            if (turnedOn === "no") yield* sayUnreported(event.threadId, NOT_TURNED_ON);
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          const session = sessions.get(event.threadId) ?? newSession(now);
          sessions.set(event.threadId, session);
          // The thread that claimed a card last speaks for it; two would overwrite each other.
          for (const [other, held] of sessions) {
            if (other !== event.threadId) letGo(held, reading.claim, name);
          }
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
      const scope = yield* Effect.scope;
      // One bad event is logged and passed over. Only a finished connector call may ask the
      // board, so it gets a fiber of its own and holds up no other event.
      const handled = (event: OrchestrationV2DomainEvent) => {
        const work = quiet("board sync could not read an event", handle(event));
        return event.type === "turn-item.updated" &&
          event.payload.type === "dynamic_tool" &&
          event.payload.completedAt !== null
          ? Effect.asVoid(Effect.forkIn(work, scope))
          : work;
      };
      // Streaming text never reaches this stream. Should it end, it is taken up again, and every
      // thread is looked at once for what was missed in between.
      const events = Effect.suspend(() =>
        Effect.forEach([...sessions.keys()], lookAgain, { discard: true }),
      ).pipe(
        Effect.andThen(
          Stream.runForEach(
            Stream.suspend(() => engine.streamReactorEvents("withTurnItems")),
            handled,
          ),
        ),
      );
      yield* forkParked(
        Effect.forever(
          quiet("board sync event stream failed", events).pipe(
            Effect.andThen(Effect.sleep(RESUBSCRIBE)),
          ),
        ),
      );
      launch = (effect) =>
        Effect.asVoid(
          Effect.forkIn(withoutParentSpan(quiet("board sync sender failed", effect)), scope),
        );
      // Only a thread with something due by the clock is looked at: a repeat, a renewal, a retry.
      yield* forkParked(
        quiet(
          "board sync timer failed",
          Effect.repeat(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              for (const [threadId, session] of sessions) {
                if (hasDue(session, now)) yield* lookAgain(threadId);
              }
            }),
            Schedule.spaced(TICK),
          ),
        ),
      );
    },
  );

  const holders = Effect.sync(
    () =>
      new Map(
        [...sessions].flatMap(([threadId, session]) =>
          [...session.cards.values()].map(({ card }) => [card, threadId] as const),
        ),
      ),
  );

  return BoardSyncReporter.of({
    start,
    handle,
    flush,
    settings: readSettings,
    ask: call,
    held,
    holders,
  });
});

export const layer = Layer.effect(BoardSyncReporter, make);
