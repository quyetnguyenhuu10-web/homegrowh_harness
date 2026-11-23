import { is_hh_error } from "@hh/error-contract"
import { resolve, join } from "node:path"
import { randomUUID } from "node:crypto"
import { mkdir, rm, rename } from "node:fs/promises"
import { createWriteStream } from "node:fs"
import { fstatSync } from "node:fs"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createChatRendererHttp } from "./chat-renderer-http.mjs"
import { createChatConversationViews } from "./chat-conversation-views.mjs"
import { resolveChatLocalConfig } from "./chat-local-config.mjs"
import { attachMcpReferences } from "@hh/chat-client/send"
import { createWorkspaceBackendService } from "./workspace-backend-service.mjs"
import { createRootEndpointClient } from "./root-endpoint-client.mjs"
import { openChatHostModelHttp } from "./chat-host-model-http.mjs"

const fault = (operation, message) =>
  ({ source: "chat_workspace", operation, type: "protocol_error", message, data: [], causes: [] })

export async function runEndpointWorkspace(endpoint) {
  const token = process.env.HH_ROOT_API_TOKEN
  delete process.env.HH_ROOT_API_TOKEN
  const client = createRootEndpointClient(endpoint, token)
  const config = await resolveChatLocalConfig()
  const calls = new Map([
    ["root.conversation.list", () => client.listConversations()],
    ["root.conversation.create", ({ conversationId }) =>
      client.createConversation(conversationId === "new" ? {} : { id: conversationId })],
    ["root.conversation.delete", input => client.deleteConversation(input)],
    ["root.conversation.title", input => client.renameConversation(input)],
    ["root.session.control", input => client.control(input)],
    ["root.session.input", input => client.enqueueInput(input)],
    ["root.session.transcript", input => client.transcript(input)],
    ["root.session.feedback", input => client.feedback(input)],
    ["root.terminal.output", input => client.terminalOutput(input)],
    ["root.terminal.history", input => client.terminalHistory(input)],
    ["root.tool.progress", input => client.toolProgress(input)],
    ["root.tool.result", input => client.toolResult(input)],
  ])

  const service = createWorkspaceBackendService({
    loadLocalConfig: async () => config,
    rootEvents: options => client.events(options),
    sendSession: ({ request, model }) => {
      const { conversationId, id, text, images } = request.input
      return client.send({ request: { conversationId, sendId: id,
        text: attachMcpReferences(text, request.input.mcpMentions), images }, model })
    },
    callRoot(operation, args) {
      const call = calls.get(operation)
      if (!call) throw fault(operation, "No configured Root endpoint supports this operation")
      return call(args)
    },
    emit(name, payload) {
      if (name === "workspace_error" && is_hh_error(payload))
        process.stderr.write(JSON.stringify(payload) + "\n")
      views.onEvent(name, payload)
    },
  })

  let initialization
  const local = () => {
    if (!initialization) initialization = (async () => {
      await service.initialize()
    })().catch(cause => { initialization = undefined; throw cause })
    return initialization
  }

  const views = createChatConversationViews({ client, service, notify: value => renderer.event(value) })
  let executor
  const executorMethods = new Set(["send", "terminal_finish_early", "mcp_list", "mcp_create", "mcp_connect"])
  const dispatch = async request => {
    await local()
    if (request.method === "get_conversation_database_path") {
      const { conversationId } = request
      await service.handleDesktopRequest({ method: "panel_context", conversationId })
      const directory = join(config.workspaceRoot, "database-snapshots")
      await mkdir(directory, { recursive: true })
      const databasePath = join(directory, conversationId + "-" + randomUUID() + ".sqlite")
      const temporary = databasePath + ".tmp"
      try {
        const stream = await client.exportDatabase(conversationId)
        await pipeline(Readable.fromWeb(stream), createWriteStream(temporary, { flags: "wx" }))
        await rename(temporary, databasePath)
        return { conversationId, databasePath }
      } finally { await rm(temporary, { force: true }) }
    }
    if (executorMethods.has(request.method)) {
      executor ??= service.handle("executor.start", {}).catch(cause => { executor = undefined; throw cause })
      await executor
    }
    return views.request(request)
  }
  const renderer = createChatRendererHttp({
    assets: resolve(config.appRoot, "plugins/chat-workspace/dist/desktop"), request: dispatch,
    fonts: async (...args) => { await local(); return service.handleFonts(...args) },
    async images(incoming, response, path) {
      const match = /^(image-upload|image)\/([a-zA-Z0-9_-]{1,160})(?:\/([0-9a-f]{64}))?$/.exec(path)
      if (!match) return false
      const [, operation, conversationId, imageId] = match
      await local()
      await service.handleDesktopRequest({ method: "panel_context", conversationId })
      if (operation === "image-upload" && incoming.method === "POST" && !imageId) {
        if (incoming.headers["content-type"] !== "application/octet-stream")
          throw fault("image_upload", "Image upload requires raw bytes")
        const image = await client.uploadImage(conversationId, Readable.toWeb(incoming))
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
        response.end(JSON.stringify({ value: image, error: null }))
        return true
      }
      if (operation === "image" && incoming.method === "GET" && imageId) {
        const image = await client.readImage(conversationId, imageId)
        response.writeHead(200, { "Content-Type": image.mime })
        await pipeline(Readable.fromWeb(image.body), response)
        return true
      }
      return false
    },
  })
  const listener = await openChatHostModelHttp({ renderer,
    port: Number(process.env.HH_CHAT_HTTP_PORT ?? "0"),
    dispatch: async request => { await local(); return service.handleHostModels(request) },
    dispatchWorkspace: dispatch,
  })
  process.stdout.write(JSON.stringify({ type: "chat_control_ready", url: listener.url }) + "\n")
  await new Promise(resolve => {
    const stop = () => {
      process.removeListener("SIGINT", stop)
      process.removeListener("SIGTERM", stop)
      process.stdin.removeListener("end", stop)
      resolve()
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
    let parentPipe = false
    try {
      const input = fstatSync(0)
      parentPipe = input.isFIFO() || !(input.isCharacterDevice()
        || input.isFile() || input.isSocket())
    } catch { /* Detached stdin. */ }
    if (parentPipe) {
      process.stdin.once("end", stop)
      process.stdin.resume()
    }
  })
  await listener.close()
  try { await initialization }
  finally { await service.close() }
}
