import { toolDefinition } from "../tool_definitions.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import { TERMINAL_TOOL_NAMES, terminalMissingSession } from "../_shared/terminal_plan.shared_leaf.js";
import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/tool_types.js";
import type { ToolExecutionContext } from "../_shared/native_tool.shared_leaf.js";

export { TERMINAL_TOOL_NAMES };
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
  return Promise.resolve(resultMessage(toolCall, terminalMissingSession(toolCall.function.name)));
}
