import type { WorkspaceHeaderState } from "../../renderer/src/workspace_header.owner.js"

export function isWorkspaceHeaderState(value: unknown): value is WorkspaceHeaderState {
  if (!value || typeof value !== "object") return false
  const state = value as Record<string, unknown>
  return Number.isSafeInteger(state.revision) && Number(state.revision) >= 0
    && (state.conversationId === null || typeof state.conversationId === "string")
    && typeof state.title === "string" && typeof state.navigationWidth === "number"
    && Number.isFinite(state.navigationWidth) && state.navigationWidth >= 0
    && ["home", "mcp", "personalization"].includes(String(state.view))
}

/** Read title through the frontend public endpoint on each invalidation.
 * No backend access, timers for polling, or optimistic selected title. */
export function startWorkspaceHeaderHttp(input: {
  origin: string; token: string
  receive(state: WorkspaceHeaderState): void
  failed(cause: unknown): void
}) {
  const abort = new AbortController()
  const headers = { Authorization: "Bearer " + input.token }
  let revision = -1
  const run = async () => {
    const stream = await fetch(new URL("/workspace-control/header-events", input.origin), {
      headers: { ...headers, Accept: "text/event-stream" }, signal: abort.signal, redirect: "error",
    })
    if (!stream.ok || !stream.body || !stream.headers.get("content-type")?.startsWith("text/event-stream"))
      throw new Error("Workspace header event stream unavailable")
    const reader = stream.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error("Workspace header event stream closed")
        buffer += decoder.decode(chunk.value, { stream: true })
        if (buffer.length > 262144) throw new Error("Workspace header event too large")
        for (;;) {
          const end = buffer.indexOf("\n\n")
          if (end < 0) break
          const packet = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (!packet.split("\n").some(line => line.startsWith("data:"))) continue
          const response = await fetch(new URL("/workspace-control/title", input.origin), {
            headers, redirect: "error", cache: "no-store",
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
          })
          // A newer commit can supersede the backend read. Its invalidation
          // is already queued on the stream; never publish the old title.
          if (response.status === 409 || response.status === 503) { await response.body?.cancel(); continue }
          const value: unknown = await response.json()
          if (!response.ok || !isWorkspaceHeaderState(value))
            throw new Error("Workspace frontend title endpoint returned an invalid response")
          if (value.revision <= revision) continue
          revision = value.revision
          input.receive(value)
        }
      }
    } finally { void reader.cancel().catch(() => undefined); reader.releaseLock() }
  }
  void run().catch(cause => { if (!abort.signal.aborted) input.failed(cause) })
  return () => abort.abort()
}
