/** Canonical cross-process error representation. Never stringify a native cause. */

// @shared-leaf-reason: Error observation and recursive HHError preservation are shared cross-process primitives for independent tool operations.
// @shared-leaf-alternatives: Each Public entry cannot observe errors that originate inside isolated child processes; private implementations would duplicate the canonical six-field error serialization.
import type { HHError } from "./tool_error.contract.js";
import type { TypeScriptToolHostResponse } from "./tool_host_contract.js";
import type { OpenAIToolResultMessage } from "./tool_types.js";
export type { HHError } from "./tool_error.contract.js";

export function isHHError(value: unknown): value is HHError {
  if (!value || typeof value !== "object") return false;
  const record = Object.fromEntries(Object.entries(value));
  return typeof record.source === "string" &&
    typeof record.operation === "string" &&
    typeof record.type === "string" &&
    typeof record.message === "string" &&
    Array.isArray(record.data) &&
    Array.isArray(record.causes) &&
    record.causes.every(isHHError);
}

/**
 * Serialize an error at the boundary where it is observed. Native Node properties
 * are kept in data[] and Error.cause is recursively retained in causes[].
 */
export function toolError(
  error: unknown,
  source: string,
  operation: string,
): HHError {
  if (isHHError(error)) return error;
  if (!(error instanceof Error)) {
    return {
      source, operation, type: "execution_error", message: String(error),
      data: [{ value: error === undefined ? "undefined" : error }], causes: [],
    };
  }
  const system = error as NodeJS.ErrnoException & { dest?: string };
  const native: Record<string, unknown> = {};
  if (error.name) native.name = error.name;
  if (typeof system.code === "string") native.code = system.code;
  if (typeof system.errno === "number") native.errno = system.errno;
  if (typeof system.syscall === "string") native.syscall = system.syscall;
  if (typeof system.path === "string") native.path = system.path;
  if (typeof system.dest === "string") native.dest = system.dest;
  if (typeof error.stack === "string") native.stack = error.stack;
  const aggregateCauses = error instanceof AggregateError
    ? error.errors.map((item: unknown) => toolError(item, source, operation))
    : [];
  return {
    source, operation,
    type: typeof system.code === "string" ? "system_error" : "execution_error",
    message: error.message,
    data: Object.keys(native).length === 0 ? [] : [native],
    causes: [
      ...aggregateCauses,
      ...(error.cause === undefined ? [] : [toolError(error.cause, source, operation)]),
    ],
  };
}

/** Keep the native/tool envelope version and correlation ID, without a legacy error schema. */
export function failedToolEnvelope(
  tool: string,
  callId: string,
  error: HHError,
): { version: 1; tool: string; call_id: string; ok: false; results: []; error: HHError } {
  return { version: 1, tool, call_id: callId, ok: false, results: [], error };
}

/** Canonical child-result gate for the same six-field HHError boundary.
 * This deliberately shares the existing isHHError implementation: the parent
 * process adapter and consumers of the original decoder path must apply one
 * exact protocol validator, including image blocks and call correlation. */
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
