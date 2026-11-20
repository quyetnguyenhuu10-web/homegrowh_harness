/** Declaration-only contract extracted from retry.public.ts. Runtime APIs remain in their original owner. */

import type { RetryRow } from "./types.js";

export type RetryHandle = {
  readonly id: string;
  current(): RetryRow | undefined;
  apply(row: RetryRow): boolean;
  settle(status: "completed" | "failed", finishedAtMs: number): boolean;
};
