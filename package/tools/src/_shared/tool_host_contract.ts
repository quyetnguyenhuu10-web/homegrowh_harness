import type { HHError } from "./tool_error.shared_leaf.js";
import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "./tool_types.js";

export interface TypeScriptToolHostRequest {
  version: 1;
  tool: string;
  toolCall: OpenAIFunctionToolCall;
  context: { repositoryPath: string; conversationId?: string; requestId?: string };
  readFiles: string[];
}

export type TypeScriptToolHostResponse =
  | { ok: true; result: OpenAIToolResultMessage; readFiles: string[] }
  | { ok: false; error: HHError };
