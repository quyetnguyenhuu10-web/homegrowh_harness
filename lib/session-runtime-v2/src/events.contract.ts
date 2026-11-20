/** Declaration-only contract extracted from events.ts. Runtime APIs remain in their original owner. */

import type { UInt64 } from "./uint64.contract.js";

import type { Result } from "./error.contract.js";

export type EventReference = {
  type: string;
  value: string;
};

export type RuntimeEventKind = "event" | "ready" | "protocol_error" | "runtime_failed" | "command_finished" | "command_failed" | "provider_http_error" | "provider_failed" | "session_failed" | "session_secondary_error";

export type RuntimeEvent = {
  kind: RuntimeEventKind;
  sequence: UInt64;
  timestamp_ms: UInt64;
  source: string;
  level: number;
  type: string;
  references: EventReference[];
  data: unknown;
  command_id?: UInt64;
  state?: string;
  result?: unknown;
  protocol_version?: number;
  exit_code?: number;
};

export type EventParseResult = Result<RuntimeEvent>;
