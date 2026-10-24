import { normalize_error } from "@hh/error-contract"
import { readFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { dirname, resolve } from "node:path"
import { parse } from "smol-toml"
import { HubChannel } from "../../../lib/message_hub/ts/hub-channel.js"
import { createLibraryRegistry } from "./library_registry.public.js"
import { createTerminalDeltaInbox } from "../internal/session/dist/session.public.js"
import { error, object, type HostEvent } from "./protocol.public.js"
import { readConfig } from "./backend/config.js"
import { createDesktopHost } from "./backend/host.public.js"
import { createMcpManager } from "../../../lib/mcp-workspace/index.js"
import { startMcpPeer } from "./native_mcp_peer.public.js"
import { openChatWorkspaceServer, type ChatWorkspaceServer } from "./server.public.js"

/** Chat Workspace owns chat/Session lifecycle and HTTP/SSE history transport.
 * SQLite operations belong to the independent Conversation Store provider.
 * Desktop Host launches this owner and displays its URL; it never
 * receives, proxies, stores or paginates conversation events.
 *
 * The right-panel mount remains a separate Host operation.
 */
export async function runChatWorkspace(): Promise<void> {
  const root = process.env.HH_DESKTOP_ROOT
  if (!root) throw error("bootstrap", "Missing Chat Workspace root")
  const config = await readConfig({
    root, workspace: process.env.HH_DESKTOP_WORKSPACE,
    conversationId: process.env.HH_DESKTOP_CONVERSATION,
    runtimePath: process.env.HH_DESKTOP_RUNTIME,
    databaseRoot: process.env.HH_DESKTOP_DATABASE_ROOT,
    mcpConfigPath: process.env.HH_DESKTOP_MCP_CONFIG,
    modelRegistrationGrant: process.env.HH_DESKTOP_MODEL_GRANT,
  })
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\hh-chat-workspace-${randomUUID()}`
    : `/tmp/hh-chat-workspace-${randomUUID()}.sock`
  const hub = await HubChannel.own(endpoint, config.nativeExecutable)
  let server: ChatWorkspaceServer | undefined
  let registry: ReturnType<typeof createLibraryRegistry> | undefined
  let inbox: ReturnType<typeof createTerminalDeltaInbox> | undefined
  let mcp: Awaited<ReturnType<typeof createMcpManager>> | undefined
  let host: Awaited<ReturnType<typeof createDesktopHost>> | undefined
  let closing = false
  let active = true
  const emit = (event: HostEvent) => server?.emit(event)
  const report = (cause: unknown) => {
    const issue = normalize_error(cause, { source: "chat_workspace", operation: "runtime" })
    emit({ type: "error", error: issue })
    process.stderr.write(`${JSON.stringify(issue)}\n`)
  }
  const close = async () => {
    if (closing) return
    closing = true
    const causes = []
    for (const shutdown of [
      () => server?.close(), () => host?.close(), () => mcp?.close(),
      () => inbox?.close(), () => { registry?.close() },
    ]) {
      try { await shutdown() } catch (cause) {
        causes.push(normalize_error(cause, { source: "chat_workspace", operation: "cleanup" }))
      }
    }
    hub.close()
    if (causes.length) report({ source: "chat_workspace", operation: "cleanup",
      type: "dependency_error", message: "Chat Workspace cleanup failed", data: [], causes })
  }
  try {
    // Direct libraries: no Plugin Service or Loader. Actual native/PTY peers
    // retain the required inter-process Message Hub transport.
    registry = createLibraryRegistry()
    const terminalHub = await HubChannel.connect(endpoint, config.nativeExecutable)
    inbox = createTerminalDeltaInbox(terminalHub, { onError: cause => emit({ type: "error", error:
      normalize_error(cause, { source: "chat_workspace", operation: "terminal_inbox" }) }) })
    await inbox.start()
    try {
      const runtime = parse(await readFile(config.runtimePath, "utf8"))
      const permissions = runtime.permissions
      if (!object(permissions) || !Array.isArray(permissions.read_execute_roots) ||
        !permissions.read_execute_roots.every((entry: unknown) => typeof entry === "string"))
        throw error("mcp_sandbox", "Missing sandbox read/execute roots")
      mcp = await createMcpManager({
        path: config.mcpConfigPath ?? resolve(root, "configs/mcp.toml"),
        endpoint, executable: config.nativeExecutable,
        sandbox: { workspace: config.workspace,
          read_execute_roots: permissions.read_execute_roots.map(entry =>
            resolve(dirname(config.runtimePath), entry)),
          network: "none", deny_write_paths: [config.runtimePath] },
        onCatalog: (servers, revision) => emit({ type: "mcp_catalog", servers, revision }),
        onError: issue => emit({ type: "error", error: issue }),
      }, { startPeer: startMcpPeer })
      void mcp.restore().catch(report)
    } catch (cause) {
      report(normalize_error(cause, { source: "chat_workspace", operation: "mcp_startup" }))
    }
    host = await createDesktopHost(config, registry, emit,
      { inbox, endpoint, address: inbox.address }, mcp)
    server = await openChatWorkspaceServer(resolve(root, "plugins/chat-workspace/dist/desktop"),
      request => host!.request(request), {
        upload: (owner, source) => host!.uploadImage(owner, source),
        read: (owner, id) => host!.readImage(owner, id),
      })
    // The launcher consumes exactly one readiness descriptor. Diagnostic logs
    // and Session errors use stderr, never the stdout readiness channel.
    process.stdout.write(`${JSON.stringify({ type: "workspace_ready", url: server.url })}\n`)
    await new Promise<void>(done => {
      const stop = () => { if (!active) return; active = false; done() }
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      process.once("SIGHUP", stop)
    })
  } finally { await close() }
}
