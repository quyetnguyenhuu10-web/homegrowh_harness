import { toolDefinition } from "../tool_definitions.js";
import { resultMessage } from "../_shared/native_tool.js";
import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "../_shared/native_tool.js";

export const TERMINAL_TOOL_NAMES = [
  "TerminalRun", "TerminalWrite", "TerminalRead", "TerminalStatus", "TerminalList", "TerminalKill", "TerminalClose",
] as const;
export const terminalToolDefinitions = TERMINAL_TOOL_NAMES.map((name) => toolDefinition(name));

// SESSION_V2_TERMINAL_NOTE(2026-10-12):
// Executed by the native tool runtime and finalized by Session, not by Node.
// Keep this standalone executor fail-closed; Session V2 consumes the validated
// native terminal plan before this JavaScript fallback can own a process.
export function executeTerminalToolCall(
  toolCall: OpenAIFunctionToolCall,
  _context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  // A standalone TypeScript caller does not own sandbox capabilities. Never
  // silently run Terminal outside the Session-owned sandbox boundary.
  return Promise.resolve(resultMessage(toolCall, {
    ok: false,
    error: {
      source: toolCall.function.name, operation: "invoke", type: "missing_session",
      message: "Terminal tools require Session to manage sandbox and terminal IPC",
      data: [], causes: [],
    },
  }));
}
