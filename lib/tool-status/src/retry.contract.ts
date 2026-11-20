/** Declaration-only contract extracted from retry.public.ts. Runtime APIs remain in their original owner. */

export type RetryEvent = {
  kind: "started" | "finished" | "failed";
  turnId: string;
  originTurnId: string;
  attempt: number;
  maximum: number;
};
