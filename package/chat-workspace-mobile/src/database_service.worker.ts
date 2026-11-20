import { parentPort } from "node:worker_threads"

if (!parentPort) throw Error("Conversation Store worker requires parentPort")
const port = parentPort
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

// Database IO owns this thread alone. No Session, timeline, tool or renderer
// state crosses into it: each reply is only a storage Result/ACK.
/** One request handler for the native Node Worker. Only the separate Public
 * worker entry creates the real Conversation Store; this implementation
 * neither imports nor proxies its facade across module owners. */
export function installDatabaseServiceWorker(database: {
  invoke(name: string, input?: Record<string, unknown>): Promise<unknown>
}): void {
const handleRequest = async (request: unknown) => {
  if (!object(request)) return
  const { id, operation, input } = request
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || typeof operation !== "string") return
  if (input !== undefined && !object(input)) return
  try {
    const result = await database.invoke(operation, input)
    port.postMessage({ id, result })
  } catch (cause) {
    const issue = object(cause) && typeof cause.source === "string"
      && typeof cause.operation === "string" && typeof cause.type === "string"
      && typeof cause.message === "string" && Array.isArray(cause.data) && Array.isArray(cause.causes)
      ? cause : { source: "database", operation, type: "dependency_error",
        message: cause instanceof Error ? cause.message : String(cause),
        data: [], causes: [] }
    port.postMessage({ id, result: { value: null, error: issue } })
  }
}
port.on("message", (request: unknown) => { void handleRequest(request) })
}
