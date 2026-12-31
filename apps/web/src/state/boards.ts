import { useAtomValue } from "@effect/atom-react";
import { createBoardEnvironmentAtoms } from "@t3tools/client-runtime/state/boards";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { formatEnvironmentQueryError } from "./query";

const boardEnvironment = createBoardEnvironmentAtoms(connectionAtomRuntime);

export function useBoards(environmentIds: ReadonlyArray<EnvironmentId>) {
  const { failure, ...view } = useAtomValue(boardEnvironment.merged(environmentIds));
  const m = useMessages();
  return {
    ...view,
    error: failure === null ? null : formatEnvironmentQueryError(failure, m),
    refresh: () => boardEnvironment.refresh(appAtomRegistry, environmentIds),
  };
}
