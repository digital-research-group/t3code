import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as BoardSyncReporter from "./BoardSyncReporter.ts";

const HOOK_KEY = `pmhk_${"k".repeat(24)}`;
const threadId = ThreadId.make("thread:board-sync");

/** Messages steered into the thread, and what the board answers to a heartbeat. */
const told: Array<{ readonly text: string; readonly mode: string }> = [];
let heartbeat: object = {};
/** The HTTP status the board answers with. */
let boardStatus = 200;
/** A tool this connection was not granted. */
let missingTool = "";
/** What the board answers to a report, when a test plays the board's own rules. */
let reportAnswer: ((args: Record<string, unknown>) => object) | undefined;
/** The thread's summary as the server holds it; null once the thread is gone. */
let shell: object | null = { status: "running", pendingRuntimeRequest: null };

interface Sent {
  readonly authorization: string | undefined;
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

const run = (
  settings: (keyFile: string) => unknown,
  keyMode: number,
  body: (
    sent: Array<Sent>,
    reporter: BoardSyncReporter.BoardSyncReporter["Service"],
    stateDir: string,
  ) => Effect.Effect<void, never, FileSystem.FileSystem>,
  /** Where the server keeps its state, for a server that starts again where another stopped. */
  stateDirectory?: string,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const keyFile = path.join(directory, "hook.key");
    const settingsFile = path.join(directory, "team-report.json");
    yield* fileSystem.writeFileString(keyFile, `${HOOK_KEY}\n`);
    yield* fileSystem.chmod(keyFile, keyMode);
    yield* fileSystem.writeFileString(settingsFile, JSON.stringify(settings(keyFile)));

    const sent: Array<Sent> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const text =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        const params = (JSON.parse(text) as { params: { name: string; arguments: Sent["args"] } })
          .params;
        sent.push({
          authorization: request.headers.authorization,
          tool: params.name,
          args: params.arguments,
        });
        const data =
          params.name === "team_status"
            ? { cards: [{ key: "DRG-12", label: "main-s1" }] }
            : params.name === "heartbeat"
              ? heartbeat
              : params.name === "report_session" && reportAnswer
                ? reportAnswer(params.arguments)
                : { ok: true };
        const reply =
          params.name === missingTool
            ? { error: { code: -32602, message: "Tool not available" } }
            : { result: { content: [{ type: "text", text: JSON.stringify(data) }] } };
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(reply), { status: boardStatus }),
        );
      }),
    );
    const layer = BoardSyncReporter.layer.pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(
        Layer.succeed(Orchestrator.OrchestratorV2, {
          streamReactorEvents: () => Stream.never,
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
      ),
      Layer.provide(Layer.succeed(HostProcess.Environment, { TEAM_REPORT_CONFIG: settingsFile })),
      Layer.provide(
        Layer.succeed(ServerConfig.ServerConfig, {
          stateDir: stateDirectory ?? directory,
        } as unknown as ServerConfig.ServerConfig["Service"]),
      ),
      Layer.provide(
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThread: () => Effect.succeed({ projectId: "project:board-sync" }),
          getThreadShell: () => Effect.sync(() => shell),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      ),
      Layer.provide(
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          sendToThread: (input: { readonly text: string; readonly mode: string }) =>
            Effect.sync(() => void told.push({ text: input.text, mode: input.mode })),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
      ),
      Layer.provide(
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.succeed({
              stdout: input.args.includes("pms-hook-key") ? `${HOOK_KEY}\n` : "",
              stderr: "",
              code: input.args.includes("pms-hook-key") ? 0 : 44,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            } as ProcessRunner.ProcessRunOutput),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* body(sent, yield* BoardSyncReporter.BoardSyncReporter, directory);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const event = (type: string, payload: object) =>
  ({ type, threadId, payload }) as unknown as OrchestrationV2DomainEvent;

const claimEvent = Effect.map(DateTime.now, (now) =>
  event("turn-item.updated", {
    id: "item:claim",
    type: "dynamic_tool",
    toolName: "mcp__pms__claim_item",
    input: { itemId: "i1", label: "main-s1" },
    output: [{ type: "text", text: '{"ok":true,"key":"DRG-12"}' }],
    completedAt: DateTime.add(now, { seconds: 1 }),
  }),
);

const projects = { "org/game": { on: true, board: "board-1", remote: "org/game" } };
const settings = (keyFile: string) => ({
  url: "https://pm.example.com/api/v1/platform-mcp",
  connections: { pms: { file: keyFile } },
  projects,
});

const runUpdated = event("run.updated", { providerInstanceId: "claudeAgent" });

it.effect("reports a thread only once its agent claims a card, then each new status", () =>
  run(settings, 0o600, (sent, reporter, stateDir) =>
    Effect.gen(function* () {
      shell = { status: "running", pendingRuntimeRequest: null };
      yield* reporter.handle(runUpdated);
      yield* reporter.flush(threadId);
      assert.deepStrictEqual(sent, []);

      const claim = yield* claimEvent;
      yield* reporter.handle(claim);
      yield* reporter.handle(claim);
      yield* reporter.flush(threadId);
      assert.deepStrictEqual(
        sent.map((call) => call.tool),
        ["team_status", "report_session"],
      );
      assert.deepStrictEqual(sent[0]?.args, { remote: "board-1" });
      assert.strictEqual(sent[1]?.authorization, `Bearer ${HOOK_KEY}`);
      assert.deepInclude(sent[1]?.args, { card: "DRG-12", label: "main-s1", state: "working" });

      // Two permissions are asked and one is answered: the thread still waits for the other.
      shell = { status: "running", pendingRuntimeRequest: { kind: "command" } };
      yield* reporter.handle(event("runtime-request.updated", { status: "resolved" }));
      yield* reporter.flush(threadId);
      assert.deepInclude(sent[2]?.args, { state: "waiting", reason: "permission" });
      yield* reporter.handle(runUpdated);
      yield* reporter.flush(threadId);
      assert.strictEqual(sent.length, 3);

      shell = { status: "completed", pendingRuntimeRequest: null };
      yield* reporter.handle(runUpdated);
      yield* reporter.flush(threadId);
      yield* reporter.flush(threadId);
      assert.strictEqual(sent.length, 4);
      assert.deepInclude(sent[3]?.args, { state: "waiting", reason: "turn" });
      const fileSystem = yield* FileSystem.FileSystem;
      const kept = yield* Effect.orDie(fileSystem.readFileString(`${stateDir}/board-sync.json`));
      assert.include(kept, '"card":"DRG-12"');

      shell = null;
      yield* reporter.handle(event("thread.deleted", {}));
      yield* reporter.flush(threadId);
      assert.deepInclude(sent[4]?.args, { state: "ended" });
      yield* reporter.flush(threadId);
      assert.strictEqual(sent.length, 5);
    }),
  ),
);

it.effect("tells a working agent, in fixed words, that a person asked for the card back", () =>
  run(settings, 0o600, (_sent, reporter) =>
    Effect.gen(function* () {
      told.length = 0;
      heartbeat = { stop: ["DRG-12"] };
      shell = { status: "running", pendingRuntimeRequest: null };
      yield* reporter.handle(yield* claimEvent);
      yield* reporter.flush(threadId);
      assert.deepStrictEqual(told, []);
      yield* TestClock.adjust("11 minutes");
      yield* reporter.flush(threadId);
      assert.strictEqual(told.length, 1);
      assert.strictEqual(told[0]?.mode, "steer");
      assert.include(told[0]?.text, "a person asked for card DRG-12 back");
      yield* TestClock.adjust("11 minutes");
      yield* reporter.flush(threadId);
      assert.strictEqual(told.length, 1);
    }),
  ),
);

it.effect("is taken by the board again after each restart, with no second claim", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDirectory = yield* fileSystem.makeTempDirectoryScoped();
    // As the board does: a report that is not newer than the one it holds is dropped as stale.
    let newest = 0;
    let shown = "";
    reportAnswer = (args) => {
      const order = Number(args.generation) * 1000 + Number(args.seq);
      if (order <= newest) return { ok: true, stale: true };
      newest = order;
      shown = String(args.state);
      return { ok: true };
    };
    shell = { status: "running", pendingRuntimeRequest: null };
    yield* run(
      settings,
      0o600,
      (_sent, reporter) =>
        Effect.gen(function* () {
          yield* reporter.handle(yield* claimEvent);
          yield* reporter.flush(threadId);
          yield* TestClock.adjust("6 minutes");
          yield* reporter.flush(threadId);
          assert.strictEqual(shown, "working");
        }),
      stateDirectory,
    );
    // Every test clock starts at zero, as a computer whose clock was set back would.
    for (const [status, want] of [
      ["completed", "waiting"],
      ["running", "working"],
      ["completed", "waiting"],
    ] as const) {
      shell = { status, pendingRuntimeRequest: null };
      yield* run(
        settings,
        0o600,
        (sent, reporter) =>
          Effect.gen(function* () {
            yield* reporter.flush(threadId);
            yield* reporter.flush(threadId);
            assert.strictEqual(shown, want);
            assert.deepStrictEqual(
              sent.map((call) => call.tool),
              ["report_session"],
            );
          }),
        stateDirectory,
      );
    }
  }).pipe(
    Effect.ensuring(Effect.sync(() => void (reportAnswer = undefined))),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);

it.effect("gives a board that fails time, then sends the status it missed", () =>
  run(settings, 0o600, (sent, reporter) =>
    Effect.gen(function* () {
      shell = { status: "running", pendingRuntimeRequest: null };
      yield* reporter.handle(yield* claimEvent);
      yield* reporter.flush(threadId);
      assert.strictEqual(sent.length, 2);

      boardStatus = 500;
      shell = { status: "completed", pendingRuntimeRequest: null };
      yield* reporter.flush(threadId);
      yield* reporter.flush(threadId);
      yield* reporter.flush(threadId);
      assert.strictEqual(sent.length, 3);

      boardStatus = 200;
      yield* TestClock.adjust("6 seconds");
      yield* reporter.flush(threadId);
      assert.strictEqual(sent.length, 4);
      assert.deepInclude(sent[3]?.args, { state: "waiting", reason: "turn" });
    }).pipe(Effect.ensuring(Effect.sync(() => void (boardStatus = 200)))),
  ),
);

it.effect("reports nothing for a card on a board no project is turned on for, and says so", () =>
  run(
    (keyFile) => ({ ...settings(keyFile), projects: { "org/game": { on: false, board: "b" } } }),
    0o600,
    (sent, reporter) =>
      Effect.gen(function* () {
        told.length = 0;
        shell = { status: "running", pendingRuntimeRequest: null };
        yield* reporter.handle(yield* claimEvent);
        yield* reporter.flush(threadId);
        assert.deepStrictEqual(sent, []);
        // The agent is told once, because the Claude Switch hook stays quiet in these threads.
        assert.strictEqual(told.length, 1);
        assert.include(told[0]?.text, "Board sync is not turned on");
      }),
  ),
);

it.effect("sends nothing with a key file that others can read", () =>
  run(settings, 0o644, (sent, reporter) =>
    Effect.gen(function* () {
      yield* reporter.handle(yield* claimEvent);
      yield* reporter.flush(threadId);
      assert.deepStrictEqual(sent, []);
    }),
  ),
);

it.effect("reads the hook key from the Keychain", () =>
  run(
    () => ({
      url: "https://pm.example.com/api/v1/platform-mcp",
      connections: { pms: { keychain: "pms-hook-key" } },
      projects,
    }),
    0o600,
    (sent, reporter) =>
      Effect.gen(function* () {
        yield* reporter.handle(yield* claimEvent);
        yield* reporter.flush(threadId);
        assert.strictEqual(sent[0]?.authorization, `Bearer ${HOOK_KEY}`);
      }),
  ),
);

it("never guesses at a connection that belongs to a desktop profile", () => {
  const connections = {
    desktop: { profile: "/Users/x/Library/Application Support/Claude" },
    pms: {},
    t3: { instance: "claudeWork" },
  };
  const name = BoardSyncReporter.connectionName;
  assert.strictEqual(name({ connections }, "pms", "claudeWork"), "t3");
  assert.strictEqual(name({ connections }, "pms", "claudeAgent"), "pms");
  assert.strictEqual(name({ connections }, "desktop", "claudeAgent"), undefined);
  assert.strictEqual(name({ connections: { one: { any: true } } }, "other", undefined), "one");
});

it.effect("keeps its key when the connection was not granted a tool", () =>
  run(
    (keyFile) => ({ connections: { DRG: { url: "https://board.test/api", file: keyFile } } }),
    0o600,
    (sent, reporter, directory) =>
      Effect.gen(function* () {
        missingTool = "get_board";
        yield* reporter.ask("DRG", "team_status", {});
        // From here on a key that was let go could not be read again.
        yield* (yield* FileSystem.FileSystem).remove(`${directory}/hook.key`);
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual((yield* reporter.ask("DRG", "get_board", {})).kind, "stop");
        assert.strictEqual((yield* reporter.ask("DRG", "next_work", {})).kind, "ok");
        assert.strictEqual(sent.length, 3);
      }).pipe(Effect.orDie, Effect.ensuring(Effect.sync(() => void (missingTool = "")))),
  ),
);
