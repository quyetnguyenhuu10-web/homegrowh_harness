/** Declaration-only contract extracted from tool_status.public.ts. Runtime APIs remain in their original owner. */

import type { ToolFailure as HHError } from "./json_failure.contract.js";

export type ObjectValue = Record<string, unknown>;

export type ToolFailure = HHError;

export type ResultView = {
  success: boolean;
  value: unknown;
  error: unknown;
  failureMessage: string;
  imageSrc?: string;
  images?: {
    src: string;
  }[];
  rawContent?: string;
};

export type McpOrigin = {
  kind: "mcp";
  tool_name: string;
  server_id: string;
  server_name: string;
  generation: string;
} | {
  kind: "mcp";
  role: "manager";
  tool_name: "ListMcp" | "LoadMcp";
};

export type ToolSnapshot = {
  kind: "snapshot";
  turnId: string;
  toolIndex: string;
  callId: string;
  name: string;
  arguments: ObjectValue;
  ready: true;
  origin?: McpOrigin;
};

export type ToolResult = {
  kind: "result";
  callId: string;
  turnId?: string;
  result: ResultView;
  origin?: McpOrigin;
};

export type Projection = {
  renderer: string;
  lifecycle: "ordinary" | "terminal_command";
  payload: ObjectValue;
};

export type NativeCommand = {
  conversationId: string;
  terminalId: string;
};

export type LifecycleRow = {
  conversationId: string;
  turnId: string;
  callId: string;
  kind: "ordinary" | "terminal_command";
  phase: "pending" | "running" | "completed";
  native: NativeCommand | null;
  delivered: NativeCommand[];
};

export type LifecycleEvent = {
  kind: "snapshot";
  conversationId: string;
  turnId: string;
  callId: string;
  ready: boolean;
  valid: boolean;
} | {
  kind: "result";
  conversationId: string;
  turnId: string;
  callId: string;
  native: NativeCommand | null;
} | {
  kind: "creation_failed";
  conversationId: string;
  turnId: string;
  callId: string;
} | {
  kind: "delivered";
  native: NativeCommand;
} | {
  kind: "output";
  native: NativeCommand;
};
