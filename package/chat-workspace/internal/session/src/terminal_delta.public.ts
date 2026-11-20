/** Standalone terminal-inbox API. Worker code remains a real Node worker module. */
import type { TerminalDeltaHub } from "./terminal_delta.contract.js";
import { Worker } from "node:worker_threads";
import { createTerminalDeltaInboxOwner } from "./terminal_delta.shared_leaf.js";
export type { TerminalDeltaHub, TerminalDeltaFrame, TerminalDeltaBatch } from "./terminal_delta.contract.js";

export function createTerminalDeltaInbox(hub: TerminalDeltaHub, options: {
  address?: string;
  workerCount?: number;
  onError?: (cause: unknown) => void;
} = {}) {
  return createTerminalDeltaInboxOwner(hub,
    () => new Worker(new URL("./terminal_delta.worker.js", import.meta.url)), options);
}
