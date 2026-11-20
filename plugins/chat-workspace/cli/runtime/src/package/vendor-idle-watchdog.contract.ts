/** Timer and event port for the Session-owned vendor watchdog in session-runner-local.ts. */

import type { SessionEvent } from "./session-runner-local.contract.js";

export type ScheduleVendorDeadline = (delayMs: number, callback: () => void) => () => void;

export type VendorIdleWatchdog = {
  observe(event: SessionEvent): void;
  close(): void;
};
