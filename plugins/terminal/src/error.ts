import type { TerminalError } from "./error.contract.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorEnvelope(value: unknown, ancestors = new Set<object>()): value is TerminalError {
  if (!record(value) || ancestors.has(value)) return false;
  if (Object.keys(value).length !== 6 || typeof value.source !== "string" ||
      typeof value.operation !== "string" || typeof value.type !== "string" ||
      typeof value.message !== "string" || !Array.isArray(value.data) || !Array.isArray(value.causes)) return false;
  ancestors.add(value);
  const children: unknown[] = value.causes;
  const valid = children.every(child => errorEnvelope(child, ancestors));
  ancestors.delete(value);
  return valid;
}

/** Plugin-owned native boundary normalization; never flatten independent causes. */
export function terminalError(operation: string, cause: unknown): TerminalError {
  const ancestors = new Set<object>();
  const normalize = (value: unknown): TerminalError => {
    if (errorEnvelope(value)) return value;
    const details: Record<string, unknown> = {};
    const error: TerminalError = {
      source: "terminal", operation, type: "system_error",
      message: typeof value === "string" ? value : "Terminal operation failed",
      data: [details], causes: [],
    };
    if (!record(value)) {
      details.thrownType = typeof value;
      details.value = typeof value === "bigint" || typeof value === "symbol" ? String(value) : value;
      return error;
    }
    if (ancestors.has(value)) {
      error.type = "cyclic_error";
      error.message = "Cyclic native error reference";
      return error;
    }
    ancestors.add(value);
    try {
      if (typeof value.message === "string") error.message = value.message;
      for (const key of ["name", "code", "errno", "syscall", "path", "stack", "api", "pid", "status", "signal", "stdout", "stderr"]) {
        const detail = value[key];
        if (detail !== undefined) details[key] = detail;
      }
      if ("cause" in value) error.causes.push(normalize(value.cause));
      if (value instanceof AggregateError && Array.isArray(value.errors)) {
        error.type = "aggregate_error";
        const errors: unknown[] = value.errors;
        for (const child of errors) error.causes.push(normalize(child));
      }
    } finally { ancestors.delete(value); }
    return error;
  };
  return normalize(cause);
}
