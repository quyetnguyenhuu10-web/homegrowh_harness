import type { OpenAIToolResultMessage } from "./tool_types.js";

/** Stable JSON result envelope; policy and execution remain with the caller. */
export function toolResult(
  callId: string,
  payload: unknown,
): OpenAIToolResultMessage {
  return { role: "tool", tool_call_id: callId, content: JSON.stringify(payload) };
}
