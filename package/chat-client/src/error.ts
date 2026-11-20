import type { ClientError } from "./types.js"
export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export function clientError(operation: string, message: string, data: unknown[] = []): ClientError {
  return { source: "chat_client", operation, type: "protocol_error", message, data, causes: [] }
}
