import { isAbsolute, resolve } from "node:path";

// @shared-leaf-reason: Independent file, shell and web tool primitives require identical input-field validation and repository-path normalization.
// @shared-leaf-alternatives: Returning every parsed field through a Public orchestrator would spread simple validation across call boundaries; copying the rules privately would allow mismatched path and input handling.
import type { OpenAIFunctionToolCall } from "./tool_types.js";
import type { ToolExecutionContext } from "./native_tool.contract.js";


export type { ToolExecutionContext } from "./native_tool.contract.js";

export function requireArguments(
  toolCall: OpenAIFunctionToolCall,
  toolName: string,
): Record<string, unknown> {
  if (toolCall.type !== "function" || toolCall.function?.name !== toolName) {
    throw new Error(`Expected function tool ${toolName}.`);
  }
  const args = toolCall.function.arguments;
  if (!args || Array.isArray(args) || typeof args !== "object") {
    throw new Error("function.arguments phải là object.");
  }
  return args;
}

export function resolveToolPath(
  context: ToolExecutionContext,
  input?: unknown,
): string {
  if (typeof input !== "string" || !input.trim()) {
    return resolve(context.repositoryPath);
  }
  const value = input.trim();
  return isAbsolute(value) ? resolve(value) : resolve(context.repositoryPath, value);
}

export function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required`);
  }
  return value.trim();
}

export function readPositiveInteger(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new Error("Expected a positive integer.");
  }
  return numeric;
}
