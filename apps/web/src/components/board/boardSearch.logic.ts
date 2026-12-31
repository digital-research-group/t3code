export interface BoardSearch {
  /** One board; every board when absent. */
  readonly board?: string | undefined;
  readonly by?: "person" | undefined;
  readonly needs?: true | undefined;
}

export function boardSearchFromUrl(search: Record<string, unknown>): BoardSearch {
  return {
    ...(typeof search.board === "string" && search.board ? { board: search.board } : {}),
    ...(search.by === "person" ? { by: "person" as const } : {}),
    ...(search.needs === true ? { needs: true as const } : {}),
  };
}
