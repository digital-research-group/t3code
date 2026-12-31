import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoardListResult } from "@t3tools/contracts/board";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export interface MergedBoards {
  readonly answers: ReadonlyArray<readonly [EnvironmentId, BoardListResult]>;
  readonly failure: Cause.Cause<unknown> | null;
  readonly isPending: boolean;
}

/** The boards that projects sync with, read across environments. */
export function createBoardEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:boards:list",
    tag: WS_METHODS.boardsList,
    staleTimeMs: 10_000,
  });
  const targetOf = (environmentId: EnvironmentId) => list({ environmentId, input: {} });
  const merged = Atom.family((key: string) =>
    Atom.make((get): MergedBoards => {
      const answers: Array<readonly [EnvironmentId, BoardListResult]> = [];
      let failure: Cause.Cause<unknown> | null = null;
      let isPending = false;
      for (const environmentId of JSON.parse(key) as ReadonlyArray<EnvironmentId>) {
        const result = get(targetOf(environmentId));
        isPending ||= result.waiting;
        if (result._tag === "Failure") failure ??= result.cause;
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value !== null) answers.push([environmentId, value]);
      }
      return { answers, failure, isPending };
    }).pipe(Atom.withLabel(`boards:merged:${key}`)),
  );
  return {
    list,
    merged: (environmentIds: ReadonlyArray<EnvironmentId>) =>
      merged(JSON.stringify(environmentIds)),
    refresh: (
      registry: AtomRegistry.AtomRegistry,
      environmentIds: ReadonlyArray<EnvironmentId>,
    ) => {
      for (const environmentId of environmentIds) registry.refresh(targetOf(environmentId));
    },
  };
}
