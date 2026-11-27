import { fork } from "node:child_process"
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"

export function validConversationId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
}

function deadline(promise, ms, message) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })]).finally(() => clearTimeout(timer))
}

export function createSurfaceProcesses({ workspaceUrl, assets }) {
  const entries = new Map()
  let closing = false
  function stop(entry) {
    if (!entry.stop) entry.stop = (async () => {
      if (entry.child.connected) entry.child.disconnect()
      try {
        await deadline(entry.exited, 2000, "Child shutdown deadline exceeded")
      } catch {
        entry.child.kill("SIGKILL")
        await deadline(entry.exited, 2000, "Child termination deadline exceeded")
      }
    })()
    return entry.stop
  }
  async function open(conversationId, signal, owner = "desktop", pageId = null) {
    if (closing || signal.aborted) throw new Error("Surface owner is closing")
    const surfaceId = randomBytes(32).toString("hex")
    const child = fork(fileURLToPath(new URL("./server.mjs", import.meta.url)), [
      "--workspace-url", workspaceUrl, "--assets", assets, "--port", "0",
      "--control-token", randomBytes(32).toString("hex"),
      "--conversation-id", conversationId, "--surface-id", surfaceId,
    ], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, execArgv: [],
      env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!["HH_CODEX_FRONTEND_GRANT","HH_ANTIGRAVITY_FRONTEND_GRANT"].includes(key))) })
    let resolveExit, rejectReady, resolveReady
    const exited = new Promise(done => { resolveExit = done })
    const ready = new Promise((done, reject) => { resolveReady = done; rejectReady = reject })
    const entry = { child, exited, stop: null, ready: false, owner, pageId, conversationId, descriptor:null }
    entries.set(surfaceId, entry)
    const onExit = (code, signalName) => {
      if (entries.get(surfaceId) === entry) entries.delete(surfaceId)
      resolveExit()
      rejectReady(new Error("Surface process exited before readiness (" + code + ", " + signalName + ")"))
    }
    child.once("exit", onExit)
    child.once("close", onExit)
    child.on("error", cause => {
      rejectReady(cause)
      if (child.pid === undefined) onExit(null, null)
    })
    child.once("message", message => {
      try {
        if (message?.kind === "startup_error") {
          const cause = new Error(String(message.message))
          cause.code = message.code
          throw cause
        }
        if (message?.kind !== "ready" || message.conversationId !== conversationId
          || message.surfaceId !== surfaceId || message.pid !== child.pid)
          throw new Error("Invalid surface readiness identity")
        const url = new URL(message.url)
        if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port
          || url.username || url.password || url.hash || url.pathname !== "/index.html"
          || url.searchParams.get("hh_chat_surface") !== surfaceId
          || !/^[a-f0-9]{64}$/.test(url.searchParams.get("cap") ?? "")
          || [...url.searchParams].length !== 2)
          throw new Error("Invalid surface readiness URL")
        resolveReady({ surfaceId, url: url.href, pid: child.pid })
      } catch (cause) { rejectReady(cause) }
    })
    const cancel = () => rejectReady(new Error("Surface request cancelled"))
    signal.addEventListener("abort", cancel, { once: true })
    try {
      const descriptor = await deadline(ready, 10000, "Surface startup deadline exceeded")
      if (closing || signal.aborted || entry.stop || child.exitCode !== null || child.signalCode !== null)
        throw new Error("Surface closed before allocation")
      entry.ready = true
      entry.descriptor = descriptor
      return descriptor
    } catch (cause) {
      try { await stop(entry) } catch (cleanup) {
        throw new AggregateError([cause, cleanup], "Surface startup and cleanup failed")
      }
      throw cause
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }
  function describe(surfaceId, owner) {
    const entry=entries.get(surfaceId)
    if (!entry?.ready || entry.stop || (owner!==undefined && entry.owner!==owner)) return null
    return {...entry.descriptor,owner:entry.owner,pageId:entry.pageId,conversationId:entry.conversationId}
  }
  async function remove(surfaceId, owner, pageId) {
    const entry = entries.get(surfaceId)
    if (!entry?.ready || (owner!==undefined && entry.owner!==owner) || (pageId!==undefined && entry.pageId!==pageId)) return false
    await stop(entry)
    return true
  }
  async function close() {
    closing = true
    await Promise.all([...entries.values()].map(stop))
  }
  return { open, remove, describe, close }
}
