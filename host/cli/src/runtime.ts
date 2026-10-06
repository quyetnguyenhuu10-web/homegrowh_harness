export type { RuntimeEvent } from "../../../plugins/database/src/types.js";

export type ToolActivity = {
  id: string;
  callId?: string;
  name: string;
  input: Record<string, unknown>;
  rawInput?: string;
  status: "pending" | "running" | "completed" | "error";
  title?: string;
  output?: string;
  metadata?: Record<string, unknown>;
  error?: string;
  rawError?: unknown;
  callPresent?: boolean;
  resultPresent?: boolean;
};
