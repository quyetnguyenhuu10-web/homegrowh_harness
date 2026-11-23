/** Standalone Chat Workspace executable entry. Only the application entry
 * composes independent Public owners; neither Public imports another. */
import { readFile } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parse } from "smol-toml"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { exactRootEndpoint, runWorkspaceToolDispatchService } from "../src/backend/tool_dispatch.public.ts"
import { createWorkspaceToolPolicyOwner } from "../src/backend/tool_dispatch_policy.public.ts"
import { openWorkspaceRepositoryStore, readWorkspaceRepositoryConfig } from "../src/backend/repository.public.ts"

const failure = (operation, message) => ({
  source: "chat_workspace", operation, type: "configuration_error",
  message, data: [], causes: [],
})
const object = value => typeof value === "object" && value !== null && !Array.isArray(value)
const original = (cause, operation) => is_hh_error(cause) ? cause
  : normalize_error(cause, { source: "chat_workspace", operation })

/** The parent owns this private pipe. The bearer URL, owner capability and
 * ephemeral MCP/terminal Hub routes must never occur in argv, env or stdout. */
function readManagedBootstrap(controller) {
  return new Promise((done, fail) => {
    let line = "", settled = false, bootstrapped = false
    const timer = setTimeout(() => finish(failure("tool_dispatch_start",
      "Trusted dispatcher bootstrap was not received")), 30000)
    const finish = (cause, bootstrap) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin.off("data", data)
      if (cause) { cleanup(); fail(cause) }
      else { bootstrapped = true; done({ bootstrap, cleanup }) }
    }
    const close = () => {
      if (!bootstrapped) finish(failure("tool_dispatch_start",
        "Trusted dispatcher bootstrap pipe closed before readiness"))
      else controller.abort()
    }
    const error = cause => {
      if (!bootstrapped) finish(original(cause, "tool_dispatch_start"))
      else controller.abort(original(cause, "tool_dispatch_stdin"))
    }
    const cleanup = () => {
      process.stdin.off("end", close)
      process.stdin.off("error", error)
    }
    const data = chunk => {
      line += String(chunk)
      if (Buffer.byteLength(line, "utf8") > 65536) {
        finish(failure("tool_dispatch_start", "Dispatcher bootstrap exceeds 64 KiB"))
        return
      }
      const end = line.indexOf("\n")
      if (end < 0) return
      let value
      try { value = JSON.parse(line.slice(0, end)) }
      catch (cause) { finish(original(cause, "tool_dispatch_start")); return }
      const keys = ["rootUrl", "root", "runtimeConfigPath", "nativeExecutable"]
      if (!object(value) || value.version !== 1 || value.kind !== "tool_dispatch_bootstrap"
        || keys.some(key => typeof value[key] !== "string" || !value[key])
        || !isAbsolute(value.root) || !isAbsolute(value.runtimeConfigPath)
        || !isAbsolute(value.nativeExecutable)
        || value.ownerToken !== undefined && (!/^[0-9a-f]{64}$/.test(value.ownerToken))
        || ["mcp", "terminalDelta"].some(key => value[key] !== undefined
          && (!object(value[key]) || typeof value[key].endpoint !== "string"
            || typeof value[key].address !== "string"))) {
        finish(failure("tool_dispatch_start", "Invalid trusted dispatcher bootstrap fields"))
        return
      }
      finish(null, value)
    }
    process.stdin.on("data", data)
    process.stdin.once("end", close)
    process.stdin.once("error", error)
    process.stdin.resume()
  })
}

/** Parent-only JSONL reads of the currently held native repo.json lease.
 * This does not expose a file path, mutation, or model-selected operation. */
function listenManagedRepositoryReads(controller, policyOwner) {
  let buffer = ""
  const reply = (id, value, issue = null) => {
    process.stdout.write(JSON.stringify({ kind: "repository_read_reply", id,
      value: issue === null ? value : null, error: issue }) + "\n")
  }
  const receive = chunk => {
    buffer += String(chunk)
    if (Buffer.byteLength(buffer, "utf8") > 4096) {
      controller.abort(failure("tool_policy_read", "Private repository read exceeds 4 KiB"))
      return
    }
    for (;;) {
      const end = buffer.indexOf("\n")
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let request
      try { request = JSON.parse(line) }
      catch { controller.abort(failure("tool_policy_read", "Invalid private repository read JSON")); return }
      if (!object(request) || request.kind !== "repository_read" ||
        typeof request.id !== "string" || !/^[0-9a-f-]{36}$/.test(request.id) ||
        typeof request.conversationId !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(request.conversationId) ||
        typeof request.operation !== "string" ||
        Object.keys(request).sort().join(",") !== "conversationId,id,kind,operation") {
        controller.abort(failure("tool_policy_read", "Invalid private repository read request"))
        return
      }
      void policyOwner.readActiveRepository(request.conversationId, request.operation)
        .then(value => reply(request.id, value), cause =>
          reply(request.id, null, original(cause, "tool_policy_read")))
    }
  }
  process.stdin.on("data", receive)
  return () => process.stdin.off("data", receive)
}

export async function main(args = process.argv.slice(2)) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  let cleanupStdin = () => {}
  let cleanupReads = () => {}
  try {
    const managed = args.length === 1 && args[0] === "--managed-stdin"
    const handoff = managed ? await readManagedBootstrap(controller) : null
    if (handoff) cleanupStdin = handoff.cleanup
    const trusted = handoff?.bootstrap
    const rootUrl = trusted?.rootUrl ?? args[0] ?? process.env.HH_ROOT_BACKEND_URL
    const workspaceConfigPath = trusted
      ? resolve(trusted.root, "configs/chat-workspace.toml")
      : args[1] ?? process.env.HH_CHAT_WORKSPACE_CONFIG_PATH
    const runtimeConfigPath = trusted?.runtimeConfigPath
      ?? args[2] ?? process.env.HH_CHAT_WORKSPACE_RUNTIME_PATH
    if (!rootUrl || !workspaceConfigPath || !runtimeConfigPath || !managed && args.length > 3)
      throw failure("tool_dispatch_start",
        "Usage: start:tool-dispatch -- <actual Root ready URL> <chat-workspace.toml> <runtimev2.toml>")
    // Reuse the dispatcher's exact Root bearer validation before sending
    // process readiness. Never guess or synthesize a port or secret.
    exactRootEndpoint(rootUrl)
    const runtimePath = resolve(runtimeConfigPath)
    let nativeExecutable = trusted?.nativeExecutable
    if (!nativeExecutable) {
      const raw = parse(await readFile(runtimePath, "utf8"))
      const descriptor = object(raw?.runtime) ? raw.runtime.tool_dispatcher_executable : undefined
      if (!object(descriptor) || typeof descriptor.path !== "string" || !descriptor.path.trim())
        throw failure("tool_dispatch_start", "Missing trusted native Tool Dispatcher executable")
      nativeExecutable = resolve(dirname(runtimePath), descriptor.path)
    }
    const policyOwner = await createWorkspaceToolPolicyOwner({
      workspaceConfigPath, runtimeConfigPath: runtimePath,
      nativeExecutable,
      ...(trusted?.mcp ? { mcp: trusted.mcp } : {}),
      ...(trusted?.terminalDelta ? { terminalDelta: trusted.terminalDelta } : {}),
    }, { readWorkspaceRepositoryConfig, openWorkspaceRepositoryStore })
    try {
      // Enter the same Root polling loop as before. The single readiness ACK
      // confirms Workspace's policy store is open and the loop is scheduled.
      const running = runWorkspaceToolDispatchService({
        rootUrl, ...(trusted?.ownerToken ? { ownerToken: trusted.ownerToken } :
          process.env.HH_GATEWAY_OWNER_TOKEN && !managed
            ? { ownerToken: process.env.HH_GATEWAY_OWNER_TOKEN } : {}),
        shutdownSignal: controller.signal,
        resolvePolicy: policyOwner.resolvePolicy,
      })
      if (managed) {
        cleanupReads = listenManagedRepositoryReads(controller, policyOwner)
        process.stdout.write(JSON.stringify({ type: "dispatcher_ready" }) + "\n")
      }
      await running
    } catch (cause) {
      if (!controller.signal.aborted || cause?.name !== "AbortError") throw cause
    } finally { await policyOwner.close() }
  } finally {
    cleanupReads()
    cleanupStdin()
    process.removeListener("SIGINT", stop)
    process.removeListener("SIGTERM", stop)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  void main().catch(cause => {
    process.stderr.write(JSON.stringify(normalize_error(cause,
      { source: "chat_workspace", operation: "tool_dispatch_bootstrap" })) + "\n")
    process.exitCode = 1
  })
