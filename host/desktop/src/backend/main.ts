import { normalize_error } from "@hh/error-contract"
import { HubChannel } from "../../../../lib/message_hub/ts/hub-channel.js"
import { createTerminalDeltaInbox } from "../../package/session/dist/session.public.js"
import { UI_ADDRESS, HOST_ADDRESS, decodeWire, encodeWire, error, isRequest, object, type HostEvent, type Result } from "../protocol.js"
import { readConfig } from "./config.js"
import { createRemotePluginRegistry, startPluginHubService } from "./plugin_service.js"
import { createDesktopHost } from "./host.public.js"

async function boot() {
  const endpoint = process.env.HH_DESKTOP_HUB_ENDPOINT, executable = process.env.HH_DESKTOP_HUB_EXECUTABLE
  const root = process.env.HH_DESKTOP_ROOT
  if (!endpoint || !executable || !root) throw error("bootstrap", "Missing Desktop Message Hub bootstrap")
  const hub = await HubChannel.connect(endpoint, executable)
  const handle = await hub.register(HOST_ADDRESS)
  let outbox = Promise.resolve()
  const log = (cause: unknown) => process.stderr.write(`${JSON.stringify(normalize_error(cause, { source: "desktop", operation: "hub" }))}\n`)
  const send = (packet: unknown) => {
    const bytes = encodeWire(packet)
    const next = outbox.then(() => hub.send(UI_ADDRESS, bytes, HOST_ADDRESS)).then(() => undefined)
    outbox = next.catch(log).then(() => undefined)
    return next
  }
  const emit = (event: HostEvent) => { void send({ version: 1, event }).catch(() => {}) }
  let dispose: (() => Promise<void>) | undefined
  try {
    const config = await readConfig({ root, workspace: process.env.HH_DESKTOP_WORKSPACE,
      conversationId: process.env.HH_DESKTOP_CONVERSATION, runtimePath: process.env.HH_DESKTOP_RUNTIME,
      databaseRoot: process.env.HH_DESKTOP_DATABASE_ROOT })
    const service = await startPluginHubService(hub)
    let registry: Awaited<ReturnType<typeof createRemotePluginRegistry>> | undefined
    let inbox: ReturnType<typeof createTerminalDeltaInbox> | undefined
    let host: Awaited<ReturnType<typeof createDesktopHost>> | undefined
    dispose = async () => {
      const failures = []
      for (const close of [() => host?.close(), () => inbox?.close(), () => registry?.close(), () => service.close()])
        try { await close() } catch (cause) { failures.push(normalize_error(cause, { source: "desktop", operation: "cleanup" })) }
      if (failures.length) throw { ...error("cleanup", "Desktop cleanup failed"), causes: failures }
    }
    registry = await createRemotePluginRegistry(hub)
    const terminalHub = await HubChannel.connect(endpoint, executable)
    inbox = createTerminalDeltaInbox(terminalHub, { onError: cause => emit({ type: "error", error:
      normalize_error(cause, { source: "desktop", operation: "terminal_inbox" }) }) })
    await inbox.start()
    host = await createDesktopHost(config, registry, emit, { inbox, endpoint, address: inbox.address })
    const desktop = host
    await send({ version: 1, id: "boot", result: { value: true, error: null } })
    let stopping = false
    for (;;) {
      const packet = await hub.receive(handle)
      if (packet.kind === "receipt") {
        if (packet.status !== "accepted" && packet.status !== "delivered") log(error("delivery", "UI delivery was not confirmed", [packet.status]))
        continue
      }
      const decoded = decodeWire(packet.payload)
      if (!object(decoded) || decoded.version !== 1 || typeof decoded.id !== "string" || !isRequest(decoded.request)) {
        log(error("request", "Invalid Desktop wire envelope")); continue
      }
      const id = decoded.id, request = decoded.request
      if (request.method === "shutdown") {
        stopping = true
        let result: Result = { value: true, error: null }
        const close = dispose; dispose = undefined
        try { await close() }
        catch (cause) { result = { value: null, error: normalize_error(cause, { source: "desktop", operation: "shutdown" }) } }
        await send({ version: 1, id, result })
        await outbox
        return
      }
      if (stopping) continue
      // Send acknowledges promptly; its Session and UI lifecycle continue
      // independently. A blocking stream read never occupies this mailbox.
      void desktop.request(request).then(value => send({ version: 1, id, result: { value, error: null } }),
        cause => send({ version: 1, id, result: { value: null, error: normalize_error(cause,
          { source: "desktop", operation: request.method }) } })).catch(log)
    }
  } catch (cause) {
    await send({ version: 1, id: "boot", result: { value: null, error: normalize_error(cause,
      { source: "desktop", operation: "bootstrap" }) } }).catch(log)
    throw cause
  } finally { try { await dispose?.() } finally { hub.close() } }
}
void boot().catch(cause => {
  process.stderr.write(`${JSON.stringify(normalize_error(cause, { source: "desktop", operation: "bootstrap" }))}\n`)
  process.exitCode = 1
})
