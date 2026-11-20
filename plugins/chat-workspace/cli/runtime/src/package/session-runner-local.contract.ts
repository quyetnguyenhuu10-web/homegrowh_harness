/** Declaration-only contract extracted from session-runner-local.ts. Runtime APIs remain in their original owner. */

export type UInt64 = number | bigint;

export type SessionEventReference = {
  type: string;
  value: string;
};

export type SessionEvent = {
  sequence: UInt64;
  timestamp_ms: UInt64;
  source: string;
  level: number;
  type: string;
  references: SessionEventReference[];
  data: unknown;
  error?: unknown;
  result?: unknown;
  state?: string;
};

export type SessionEventBuffer = {
  push(...events: SessionEvent[]): number;
};

export type SessionRunControl = {
  cancel(): Promise<void>;
};
