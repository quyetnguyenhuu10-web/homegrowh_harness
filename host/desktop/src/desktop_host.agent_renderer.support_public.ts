import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron"
import { randomUUID } from "node:crypto"

/** Sole owner of renderer acknowledgements for agent-initiated extension actions.
 * A timed-out or navigated command is rejected, never replayed anonymously.
 */
export function createDesktopAgentRendererBridge(deps: {
  getContents: () => WebContents | undefined
  getChatUrl: () => string
  protocol: {
    error(operation: string, message: string, data?: unknown[]): unknown
    object(value: unknown): value is Record<string, unknown>
  }
}) {
  const { error, object } = deps.protocol
  const pending = new Map<string, { resolve: (value: true) => void;
    reject: (cause: unknown) => void; timer: ReturnType<typeof setTimeout> }>()

  const cancel = (cause: unknown) => {
    for (const [id, request] of pending) {
      clearTimeout(request.timer)
      pending.delete(id)
      request.reject(cause)
    }
  }

  const notify = (method: "refresh" | "open" | "reload", extensionId?: string,
    conversationId?: string): Promise<true> => {
    const contents = deps.getContents()
    if (!contents || contents.isDestroyed() || !deps.getChatUrl() || contents.isLoadingMainFrame())
      throw error("extension_agent_view", "Chat Workspace renderer is unavailable")
    const requestId = randomUUID()
    return new Promise<true>((done, fail) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        fail(error("extension_agent_view", "Renderer did not acknowledge extension operation",
          [{ requestId, method, extensionId }]))
      }, 120_000)
      pending.set(requestId, { resolve: done, reject: fail, timer })
      try { contents.send("desktop:extension-agent-command", { requestId, method, extensionId, conversationId }) }
      catch (cause) { clearTimeout(timer); pending.delete(requestId); fail(cause) }
    })
  }

  const register = (contents: WebContents,
    sender: (event: IpcMainEvent | IpcMainInvokeEvent) => void,
    report: (cause: unknown, operation: string) => void) => {
    ipcMain.on("desktop:extension-agent-ack", (event, request: unknown) => {
      try {
        sender(event)
        if (!object(request) || typeof request.requestId !== "string")
          throw error("extension_agent_view", "Invalid renderer acknowledgement")
        const waiting = pending.get(request.requestId)
        if (!waiting) return
        pending.delete(request.requestId)
        clearTimeout(waiting.timer)
        if (request.error === null && request.value === true) waiting.resolve(true)
        else waiting.reject(request.error ?? error("extension_agent_view", "Renderer rejected extension operation"))
      } catch (cause) { report(cause, "extension_agent_ack") }
    })
    contents.on("render-process-gone", () =>
      cancel(error("extension_agent_view", "Extension renderer process stopped")))
  }

  return { notify, cancel, register }
}
