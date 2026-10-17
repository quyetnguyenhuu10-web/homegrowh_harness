import { isHHError } from "./tool_error.shared_leaf.js";
import type { TypeScriptToolHostResponse } from "./tool_host_contract.js";
import type { OpenAIToolResultMessage } from "./tool_types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const items: unknown[] = value;
  return items.every((item: unknown) => typeof item === "string");
}

function isToolContent(value: unknown): value is OpenAIToolResultMessage["content"] {
  if (typeof value === "string") return true;
  if (!Array.isArray(value)) return false;
  const parts: unknown[] = value;
  return parts.length > 0 && parts.every((part: unknown) => {
    if (!isRecord(part)) return false;
    if (part.type === "input_text") return typeof part.text === "string";
    return part.type === "input_image" && typeof part.image_url === "string"
      && part.image_url.startsWith("data:image/");
  });
}

export function decodeToolHostResponse(stdout: string, callId: string): TypeScriptToolHostResponse {
  const parsed: unknown = JSON.parse(stdout);
  if (!isRecord(parsed)) throw new Error("Invalid tool host response");
  if (parsed.ok === false) {
    if (!isHHError(parsed.error)) throw new Error("Tool host failure must contain HHError");
    return { ok: false, error: parsed.error };
  }
  if (parsed.ok !== true || !isRecord(parsed.result) || !isStringArray(parsed.readFiles)) {
    throw new Error("Invalid tool host success response");
  }
  const { result, readFiles } = parsed;
  if (result.role !== "tool" || result.tool_call_id !== callId || !isToolContent(result.content)) {
    throw new Error("Tool host result correlation mismatch");
  }
  return { ok: true, result: { role: "tool", tool_call_id: callId, content: result.content },
    readFiles };
}
