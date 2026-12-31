import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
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

// A board that misbehaves: each test decides what it answers, and when.

interface Call {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}
interface World {
  readonly calls: Array<Call>;
  readonly told: Array<{ readonly threadId: string; readonly text: string }>;
  readonly shells: Map<string, object>;
  /** Answers a call: a status with data, "hang" for one that never answers, or undefined for ok. */
  answer: (call: Call) => { status?: number; data?: object } | "hang" | undefined;
  /** What reading a thread's summary or steering it does before it succeeds. */
  onShell: (threadId: string) => Effect.Effect<void>;
  steerFails: boolean;
  readonly events: Queue.Queue<OrchestrationV2DomainEvent>;
  /** The event stream the reporter subscribes to, counted so a test can make one fail. */
  stream: () => Stream.Stream<OrchestrationV2DomainEvent, string>;
}

const running = { status: "running", pendingRuntimeRequest: null };
const idle = { status: "completed", pendingRuntimeRequest: null };
const A = ThreadId.make("thread:a");
const B = ThreadId.make("thread:b");

const scenario = (
  body: (
    world: World,
    reporter: BoardSyncReporter.BoardSyncReporter["Service"],
  ) => Effect.Effect<void, never, import("effect/Scope").Scope>,
) =>
  Effect.gen(function* () {
    // Files are kept in memory, so nothing here waits for anything but the test clock.
    const files = new Map<string, string>([
      ["/state/hook.key", `pmhk_${"k".repeat(24)}`],
      [
        "/state/team-report.json",
        JSON.stringify({
          url: "https://pm.example.com/mcp",
          connections: { pms: { file: "/state/hook.key" } },
          projects: { "org/game": { on: true, board: "board-1", remote: "org/game" } },
        }),
      ],
    ]);
    const fileSystem = FileSystem.layerNoop({
      readFileString: (file) => Effect.sync(() => files.get(file) ?? "[]"),
      stat: () => Effect.succeed({ type: "File", mode: 0o600 } as FileSystem.File.Info),
      makeDirectory: () => Effect.void,
      makeTempDirectoryScoped: () => Effect.succeed("/state/temp"),
      writeFileString: (file, contents) => Effect.sync(() => void files.set(file, contents)),
      rename: (from, to) => Effect.sync(() => void files.set(to, files.get(from) ?? "")),
    });
    const world: World = {
      calls: [],
      told: [],
      shells: new Map<string, object>([
        [A, running],
        [B, running],
      ]),
      answer: () => undefined,
      onShell: () => Effect.void,
      steerFails: false,
      events: yield* Queue.unbounded<OrchestrationV2DomainEvent>(),
      stream: () => Stream.fromQueue(world.events),
    };
    const http = HttpClient.make((request) =>
      Effect.suspend(() => {
        const text =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const params = text === "" ? undefined : JSON.parse(text).params;
        const call: Call = { tool: params?.name ?? "look", args: params?.arguments ?? {} };
        world.calls.push(call);
        const answer = world.answer(call);
        if (answer === "hang") return Effect.never;
        const cards = [...world.shells.keys()].map((id) => ({
          key: "DRG-1",
          label: `label-${id}`,
        }));
        const data = answer?.data ?? (call.tool === "team_status" ? { cards } : { ok: true });
        const reply =
          call.tool === "look"
            ? data
            : { result: { content: [{ type: "text", text: JSON.stringify(data) }] } };
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(reply), { status: answer?.status ?? 200 }),
          ),
        );
      }),
    );
    const layer = BoardSyncReporter.layer.pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(
        Layer.succeed(Orchestrator.OrchestratorV2, {
          streamReactorEvents: () => world.stream(),
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
      ),
      Layer.provide(
        Layer.succeed(HostProcess.Environment, { TEAM_REPORT_CONFIG: "/state/team-report.json" }),
      ),
      Layer.provide(
        Layer.succeed(ServerConfig.ServerConfig, {
          stateDir: "/state",
        } as unknown as ServerConfig.ServerConfig["Service"]),
      ),
      Layer.provide(
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThread: () => Effect.succeed({ projectId: "project:p" }),
          getThreadShell: (id: string) =>
            Effect.andThen(
              world.onShell(id),
              Effect.sync(() => world.shells.get(id) ?? null),
            ),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      ),
      Layer.provide(
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          sendToThread: (input: { readonly threadId: string; readonly text: string }) =>
            world.steerFails
              ? Effect.die("the thread took no message")
              : Effect.sync(() => void world.told.push(input)),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
      ),
      Layer.provide(
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () => Effect.die("no Keychain here"),
        } as unknown as ProcessRunner.ProcessRunner["Service"]),
      ),
      Layer.provide(fileSystem),
    );
    yield* Effect.gen(function* () {
      yield* body(world, yield* BoardSyncReporter.BoardSyncReporter);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const event = (threadId: ThreadId, type: string, payload: object) =>
  ({ type, threadId, payload }) as unknown as OrchestrationV2DomainEvent;
const claim = (threadId: ThreadId, input: object = { itemId: "i1", label: `label-${threadId}` }) =>
  Effect.map(DateTime.now, (now) =>
    event(threadId, "turn-item.updated", {
      id: `item:claim:${threadId}`,
      type: "dynamic_tool",
      toolName: "mcp__pms__claim_item",
      input,
      output: [{ type: "text", text: '{"ok":true,"key":"DRG-1"}' }],
      completedAt: DateTime.add(now, { seconds: 1 }),
    }),
  );
const updated = (threadId: ThreadId) =>
  event(threadId, "run.updated", { providerInstanceId: "claudeAgent" });
// A reply's text is read through promises, which the test clock does not wait for.
const settle = Effect.repeat(Effect.yieldNow, { times: 50 });
const advance = Effect.fnUntraced(function* (seconds: number) {
  yield* settle;
  for (let left = seconds; left > 0; left -= 10) {
    yield* TestClock.adjust(`${Math.min(left, 10)} seconds`);
    yield* settle;
  }
});
const reports = (world: World) =>
  world.calls.filter((call) => call.tool === "report_session").map((call) => call.args);

it.effect("reports a card claimed while the board could not be asked, once it answers", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      world.answer = () => ({ status: 503 });
      yield* Queue.offer(world.events, yield* claim(A));
      yield* advance(5);
      assert.deepStrictEqual(reports(world), []);
      world.answer = () => undefined;
      yield* advance(120);
      assert.deepInclude(reports(world)[0], { card: "DRG-1", state: "working" });
      assert.deepStrictEqual(world.told, []);
    }),
  ),
);

it.effect("keeps reading other threads while one claim waits for the board", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      world.answer = (call) => (call.tool === "team_status" ? "hang" : undefined);
      yield* Queue.offer(world.events, yield* claim(A));
      yield* Queue.offer(
        world.events,
        yield* claim(B, { remote: "org/game", card: "DRG-1", label: "label-b" }),
      );
      yield* advance(1);
      assert.deepInclude(reports(world)[0], { label: "label-b" });
    }),
  ),
);

it.effect("goes on after a fault nobody expected", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      world.onShell = (id) => (id === A ? Effect.die("a broken row") : Effect.void);
      yield* Queue.offer(world.events, yield* claim(A));
      yield* advance(1);
      yield* Queue.offer(world.events, yield* claim(B));
      yield* advance(60);
      assert.isTrue(reports(world).some((report) => report.label === "label-thread:b"));
    }),
  ),
);

it.effect("takes the event stream up again when it ends, and catches up on what it missed", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      let subscriptions = 0;
      const first = yield* claim(A);
      world.stream = () => {
        subscriptions += 1;
        return subscriptions === 1
          ? Stream.concat(Stream.make(first), Stream.fail("a database hiccup"))
          : Stream.fromQueue(world.events);
      };
      yield* reporter.start();
      yield* advance(1);
      // The stream has ended with an error, and the status changes while nobody listens.
      world.shells.set(A, idle);
      yield* advance(20);
      assert.strictEqual(subscriptions, 2);
      assert.deepStrictEqual(
        reports(world).map((report) => report.state),
        ["working", "waiting"],
      );
    }),
  ),
);

it.effect("reports a status at once while the board cannot hold a look open", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      world.answer = (call) => (call.tool === "look" ? { status: 502 } : undefined);
      yield* Queue.offer(world.events, yield* claim(A));
      yield* advance(300);
      world.shells.set(A, idle);
      yield* Queue.offer(world.events, updated(A));
      yield* advance(1);
      assert.strictEqual(reports(world).at(-1)?.state, "waiting");
      // A failing look is tried again after 5 s, then twice as long each time.
      assert.isBelow(world.calls.filter((call) => call.tool === "look").length, 10);
    }),
  ),
);

it.effect("does not hold up one thread's status behind another thread's busy turn", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      yield* Queue.offer(world.events, yield* claim(A));
      yield* Queue.offer(world.events, yield* claim(B));
      yield* advance(10);
      // A's turn sends events all the time; B stops in the middle of it.
      yield* Queue.offer(world.events, updated(A));
      yield* settle;
      yield* TestClock.adjust("100 millis");
      yield* Queue.offer(world.events, updated(A));
      world.shells.set(B, idle);
      yield* Queue.offer(world.events, updated(B));
      yield* settle;
      yield* TestClock.adjust("50 millis");
      yield* settle;
      assert.deepInclude(reports(world).at(-1), { label: "label-thread:b", state: "waiting" });
    }),
  ),
);

it.effect("says that a deleted thread ended even when the first try fails", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      yield* Queue.offer(world.events, yield* claim(A));
      yield* advance(1);
      world.answer = () => ({ status: 503 });
      world.shells.delete(A);
      yield* Queue.offer(world.events, event(A, "thread.deleted", {}));
      yield* advance(1);
      world.answer = () => undefined;
      const before = reports(world).length;
      yield* advance(60);
      assert.deepInclude(reports(world)[before], { state: "ended" });
      const after = reports(world).length;
      yield* advance(1200);
      assert.strictEqual(reports(world).length, after);
    }),
  ),
);

it.effect("tells the agent again when a notice did not reach it", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      world.answer = (call) =>
        call.tool === "heartbeat" ? { data: { ok: true, stop: ["DRG-1"] } } : undefined;
      yield* reporter.handle(yield* claim(A));
      yield* reporter.flush(A);
      world.steerFails = true;
      yield* advance(660);
      yield* reporter.flush(A);
      world.steerFails = false;
      yield* reporter.flush(A);
      yield* reporter.flush(A);
      assert.strictEqual(world.told.length, 1);
      assert.include(world.told[0]?.text, "asked for card DRG-1 back");
    }),
  ),
);

it.effect("starts no turn to tell an idle thread, only one with a turn to steer", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      world.answer = (call) =>
        call.tool === "heartbeat" ? { data: { ok: true, stop: ["DRG-1"] } } : undefined;
      yield* reporter.handle(yield* claim(A));
      yield* reporter.flush(A);
      // The turn is over and a background command still runs, so the thread counts as working.
      world.shells.set(A, { ...idle, pendingBackgroundTasks: [{}] });
      yield* advance(660);
      yield* reporter.flush(A);
      assert.deepStrictEqual(world.told, []);
      world.shells.set(A, running);
      yield* reporter.flush(A);
      assert.strictEqual(world.told.length, 1);
    }),
  ),
);

it.effect("starts no turn for a claim whose turn ended before the board answered", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      world.answer = (call) => (call.tool === "team_status" ? { data: { cards: [] } } : undefined);
      world.shells.set(A, idle);
      yield* reporter.handle(yield* claim(A));
      yield* advance(60);
      assert.deepStrictEqual(world.told, []);
    }),
  ),
);

it.effect("lets the thread that claimed a card last report it, not two at once", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      // As the board does: a report with an older generation than the newest is stale.
      let newest = 0;
      let shown = "";
      world.answer = (call) => {
        if (call.tool !== "report_session") return undefined;
        const generation = Number(call.args.generation);
        if (generation < newest) return { data: { ok: false, stale: true } };
        newest = generation;
        shown = String(call.args.state);
        return undefined;
      };
      const same = { remote: "org/game", card: "DRG-1", label: "one-label" };
      yield* reporter.handle(yield* claim(A, same));
      yield* reporter.flush(A);
      yield* advance(120);
      yield* reporter.handle(yield* claim(B, same));
      yield* reporter.flush(B);
      world.shells.set(A, idle);
      yield* reporter.handle(updated(A));
      yield* reporter.flush(A);
      yield* reporter.flush(A);
      assert.strictEqual(shown, "working");
    }),
  ),
);

it.effect("takes calls that fail together as one failure, and is soon back", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      const threads = Array.from({ length: 10 }, (_, index) => ThreadId.make(`thread:${index}`));
      for (const thread of threads) world.shells.set(thread, running);
      world.answer = () => ({ status: 503 });
      for (const thread of threads) yield* Queue.offer(world.events, yield* claim(thread));
      yield* advance(1);
      world.answer = () => undefined;
      yield* advance(20);
      assert.strictEqual(new Set(reports(world).map((report) => report.label)).size, 10);
    }),
  ),
);

it.effect("control: reports a claim, its end and nothing else on a healthy board", () =>
  scenario((world, reporter) =>
    Effect.gen(function* () {
      yield* reporter.start();
      yield* Queue.offer(world.events, yield* claim(A));
      yield* advance(1);
      world.shells.set(A, idle);
      yield* Queue.offer(world.events, updated(A));
      yield* advance(600);
      assert.deepStrictEqual(
        reports(world).map((report) => report.state),
        ["working", "waiting"],
      );
    }),
  ),
);

// Twenty threads work, ask, stop and start while two calls in five fail in some way. Once the
// board is well again it must show what every thread does, whatever was lost on the way.
it.effect.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])(
  "shows every thread as it is once a failing board recovers (seed %d)",
  (seed) =>
    scenario((world, reporter) =>
      Effect.gen(function* () {
        let state = seed;
        const random = () => {
          state = (state * 48_271) % 2_147_483_647;
          return state / 2_147_483_647;
        };
        const states = [
          { shell: running, shown: "working" },
          { shell: idle, shown: "waiting" },
          {
            shell: { status: "running", pendingRuntimeRequest: { kind: "command" } },
            shown: "waiting",
          },
          { shell: { status: "failed", pendingRuntimeRequest: null }, shown: "blocked" },
        ];
        const threads = Array.from({ length: 20 }, (_, index) => ThreadId.make(`thread:${index}`));
        for (const thread of threads) world.shells.set(thread, running);
        const truth = new Map<string, string>(threads.map((id) => [`label-${id}`, "working"]));
        const board = new Map<string, { order: number; state: string }>();
        let failing = true;
        world.answer = (call) => {
          const luck = failing ? random() : 1;
          if (luck < 0.15) return { status: 503 };
          if (luck < 0.2) return "hang";
          if (luck < 0.25) return { status: 429 };
          if (call.tool === "report_session") {
            const label = String(call.args.label);
            const order = Number(call.args.generation) * 1000 + Number(call.args.seq);
            if (order < (board.get(label)?.order ?? 0)) return { data: { ok: false, stale: true } };
            board.set(label, { order, state: String(call.args.state) });
            // Taken by the board, and the answer lost on the way back.
            if (luck < 0.4) return { status: 502 };
          }
          return undefined;
        };
        yield* reporter.start();
        for (const thread of threads) yield* Queue.offer(world.events, yield* claim(thread));
        for (let step = 0; step < 60; step++) {
          const thread = threads[Math.floor(random() * threads.length)]!;
          const next = states[Math.floor(random() * states.length)]!;
          world.shells.set(thread, next.shell);
          truth.set(`label-${thread}`, next.shown);
          yield* Queue.offer(world.events, updated(thread));
          yield* advance(10);
        }
        failing = false;
        // The longest pause after a failing board is five minutes, and a report follows it.
        yield* advance(700);
        const shown = new Map([...board].map(([label, { state }]) => [label, state]));
        assert.deepStrictEqual([...shown].toSorted(), [...truth].toSorted());
        // About one report a thread every five minutes and one a change, retries included.
        assert.isBelow(reports(world).length, 400);
      }),
    ),
);
