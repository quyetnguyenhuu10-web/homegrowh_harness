/** Declaration-only contract extracted from database-api.ts. Runtime APIs remain in their original owner. */
import type { RuntimeEvent } from "../runtime.js";

export type DatabaseHistory = {
  messages: Array<Record<string, unknown>>;
};

export type MaterializedHistoryResult = {
  row_position: bigint;
  message_count: number;
};

export type DatabaseProtocolHistory = {
  messages: unknown[];
} | {
  input: unknown[];
};

export type DatabaseSessionCurrent = {
  provider?: string;
  model_id: string;
  messages: Array<Record<string, unknown>>;
};

export type AppendUserResult = {
  row_position: bigint;
};
/** Capability interface only: callers must not load the DB worker to name its methods. */
export type DatabaseApi = {
  close?(): Promise<void>;
  appendEvent(directory: string, file: string, event: RuntimeEvent): Promise<AppendUserResult>;
  saveTerminalResult?(directory: string, file: string, terminalId: string,
    commandId: number, bytesBase64: string): Promise<void>;
  readTerminalStream?(directory: string, file: string, terminalId: string,
    commandId: number): Promise<{ ansiBase64: string; completed: boolean }>;
  page(directory: string, file: string, before?: bigint, limit?: number, after?: bigint): Promise<{
    events: RuntimeEvent[]; has_older: boolean; has_newer: boolean;
  }>;
  appendUser(directory: string, file: string, event: RuntimeEvent): Promise<AppendUserResult>;
  readMessageBody(directory: string, file: string): Promise<DatabaseHistory | null>;
  materializeNormalizedHistory(directory: string, file: string): Promise<MaterializedHistoryResult>;
  readNormalizedHistory(directory: string, file: string): Promise<DatabaseHistory | null>;
  readProtocolHistory(directory: string, file: string, endpointUrl: string,
    includeThinkingInHistory?: boolean): Promise<DatabaseProtocolHistory>;
  getSessionCurrent(directory: string, file: string): Promise<DatabaseSessionCurrent | null>;
};
