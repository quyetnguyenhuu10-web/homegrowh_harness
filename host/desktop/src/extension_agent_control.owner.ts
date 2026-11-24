import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AgentExtensionCommand } from "./extension_agent_control.owner.contract.js";


export type { AgentExtensionCommand } from "./extension_agent_control.owner.contract.js";

type ControlResult = { value: unknown; error: unknown }
type ControlProtocol = {
  /** Public Host owns the canonical error implementation and its context. */
  normalizeError(cause: unknown, operation: string): unknown
  error(operation: string, message: string, data?: unknown[]): unknown
  object(value: unknown): value is Record<string, unknown>
}

/** Only the trusted Chat Workspace child receives this bearer secret.
 * It does not appear in renderer globals, web pages, catalog metadata or logs.
 * Approval remains owned by the Session V2 tool flow before this request.
 */
export async function startExtensionAgentControl(
  invoke: (command: AgentExtensionCommand) => Promise<ControlResult>,
  { normalizeError, error, object }: ControlProtocol,
  configuredSecret?: string,
) {
  const secret = configuredSecret ?? randomBytes(32).toString("hex")
  if (!/^[0-9a-f]{64}$/.test(secret)) throw error("extension_agent_control", "Invalid Host capability")
  const fail = (cause: unknown): ControlResult => ({ value: null,
    error: normalizeError(cause, "extension_agent_control"),
  })
  const respond = (response: ServerResponse, status: number, body: ControlResult) => {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
    response.end(JSON.stringify(body))
  }
  const parseCommand = (input: unknown): AgentExtensionCommand => {
    if (!object(input) || typeof input.method !== "string")
      throw error("extension_agent_control", "Invalid extension agent request")
    if (input.method === "list") {
      if (Object.keys(input).some(key => key !== "method"))
        throw error("extension_agent_control", "Unexpected list arguments")
      return { method: "list" }
    }
    if (input.method !== "deploy" && input.method !== "open")
      throw error("extension_agent_control", "Unsupported extension agent method")
    if (typeof input.extensionId !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(input.extensionId))
      throw error("extension_agent_control", "Invalid extension identity")
    if (input.method === "deploy") {
      if (typeof input.install !== "boolean" ||
        Object.keys(input).some(key => !["method", "extensionId", "install"].includes(key)))
        throw error("extension_agent_control", "Invalid deploy arguments")
      return { method: "deploy", extensionId: input.extensionId, install: input.install }
    }
    if (input.conversationId !== undefined &&
      (typeof input.conversationId !== "string" || !input.conversationId ||
        input.conversationId.length > 256))
      throw error("extension_agent_control", "Invalid conversation identity")
    if (Object.keys(input).some(key => !["method", "extensionId", "conversationId"].includes(key)))
      throw error("extension_agent_control", "Unexpected open arguments")
    return { method: "open", extensionId: input.extensionId,
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId as string }) }
  }
  const requestBody = async (request: IncomingMessage): Promise<unknown> => {
    if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
      throw error("extension_agent_control", "Content-Type must be application/json")
    let body = ""
    for await (const chunk of request) {
      body += String(chunk)
      if (Buffer.byteLength(body) > 16384)
        throw error("extension_agent_control", "Extension request exceeds size limit")
    }
    try { return JSON.parse(body) as unknown }
    catch (cause) { throw {
      source: "desktop", operation: "extension_agent_control", type: "validation_error",
      message: "Malformed request JSON", data: [], causes: [
        normalizeError(cause, "parse_extension_agent_json"),
      ],
    } }
  }
  const authenticated = (request: IncomingMessage) => {
    const supplied = request.headers.authorization
    if (!supplied || !supplied.startsWith("Bearer ")) return false
    const token = supplied.slice(7)
    const a = Buffer.from(token)
    const b = Buffer.from(secret)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const server = createServer((request, response) => {
    void (async () => {
      if (request.url !== "/extension-control" || request.method !== "POST") {
        respond(response, 404, fail(error("extension_agent_control", "Unknown endpoint")))
        return
      }
      if (!authenticated(request)) {
        respond(response, 401, fail(error("extension_agent_control", "Unauthorized caller")))
        return
      }
      try {
        const command = parseCommand(await requestBody(request))
        respond(response, 200, await invoke(command))
      } catch (cause) { respond(response, 400, fail(cause)) }
    })().catch(cause => {
      if (!response.headersSent) respond(response, 500, fail(cause))
      else response.destroy()
    })
  })
  server.requestTimeout = 30_000
  server.headersTimeout = 15_000
  try {
    await new Promise<void>((done, rejectStart) => {
      server.once("error", rejectStart)
      server.listen(0, "127.0.0.1", () => { server.off("error", rejectStart); done() })
    })
    const address = server.address()
    if (!address || typeof address === "string")
      throw error("extension_agent_control", "No local control port was allocated")
    return { url: `http://127.0.0.1:${address.port}/extension-control`, secret,
      close: async () => {
        if (!server.listening) return
        await new Promise<void>((done, rejectClose) => server.close(cause =>
          !cause || (cause as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING"
            ? done() : rejectClose(cause)))
      },
    }
  } catch (cause) { server.close(); throw cause }
}
