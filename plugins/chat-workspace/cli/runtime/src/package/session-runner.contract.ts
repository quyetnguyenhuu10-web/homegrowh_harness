/** Declaration-only contract extracted from session-runner.public.ts. Runtime APIs remain in their original owner. */

import type { PreparedSessionConfig } from "../lib/session-config-api.contract.js";

import type { SessionEvent } from "./session-runner-local.contract.js";

export type WorkerRequest = {
  type: "run";
  id: number;
  config: PreparedSessionConfig;
} | {
  type: "cancel";
  id: number;
  requestId: number;
};

export type WorkerResponse = {
  type: "ready";
  ok: true;
} | {
  type: "ready";
  ok: false;
  error: unknown;
} | {
  type: "event";
  id: number;
  event: SessionEvent;
} | {
  type: "done";
  id: number;
} | {
  type: "error";
  id: number;
  error: unknown;
} | {
  type: "control_ready";
  id: number;
} | {
  type: "cancel_result";
  requestId: number;
  ok: true;
} | {
  type: "cancel_result";
  requestId: number;
  ok: false;
  error: unknown;
};

export type RunnerWorker = {
  onmessage: ((message: MessageEvent<WorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(request: WorkerRequest): void;
  unref(): void;
};

/** Hub capabilities needed by a Session worker transport. The public Host
 * supplies a connected HubChannel; the transport only manages its own
 * request/response addresses and delivery receipts. */
export type RunnerHubTransport = {
  readonly endpoint: string;
  readonly executable: string;
  register(address: string): Promise<string>;
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>;
  receive(handle: string): Promise<{
    kind: "data" | "receipt";
    message_id: string;
    address: string;
    status: string;
    payload: Uint8Array;
  }>;
};
