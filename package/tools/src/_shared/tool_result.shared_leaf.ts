import type { OpenAIToolResultMessage } from "./tool_types.js";

// @shared-leaf-reason: Every tool execution path needs the same provider message envelope and call-id correlation for tool results.
// @shared-leaf-alternatives: Public-only assembly would require forwarding raw result shapes through every distinct operation; duplicating the envelope in private leaves risks inconsistent correlation.
/** Stable JSON result envelope; policy and execution remain with the caller. */
export function toolResult(
  callId: string,
  payload: unknown,
): OpenAIToolResultMessage {
  return { role: "tool", tool_call_id: callId, content: JSON.stringify(payload) };
}

/** Tool-call aware projection of the same canonical result envelope. */
export function resultMessage(
  toolCall: { id: string },
  payload: unknown,
): OpenAIToolResultMessage {
  return toolResult(toolCall.id, payload);
}
