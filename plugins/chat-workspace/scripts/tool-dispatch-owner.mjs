/** Chat Workspace's executable composition owns a separate Node Dispatcher
 * service. Root supplies its already-open random HTTP URL and Hub routes; no
 * repository/tool policy is imported or executed in the Root process. */
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { is_hh_error, normalize_error } from "@hh/error-contract"

const issue = (operation, type, message, data = [], causes = []) => ({
  source: "chat_workspace", operation, type, message, data, causes,
})
const original = (cause, operation) => is_hh_error(cause) ? cause
  : normalize_error(cause, { source: "chat_workspace", operation })

function childEnvironment() {
  // Keep only OS runtime requirements. The Root's configuration, model keys
  // and authenticated owner capability travel neither in argv nor child env.
  const env = { ELECTRON_RUN_AS_NODE: "1" }
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
    "PROGRAMDATA", "ProgramFiles", "ProgramFiles(x86)", "LANG", "LC_ALL"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

export async function startWorkspaceToolDispatchOwner(input) {
  const executable = resolve(dirname(fileURLToPath(import.meta.url)), "tool_dispatch_cli.mjs")
  const child = spawn(process.execPath, [executable, "--managed-stdin"], {
    cwd: input.root, env: childEnvironment(), windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
  let ready = false, stopping = false, stderr = "", stderrLine = ""
  let processFailure, childStatus
  const errors = []
  const repositoryReads = new Map()
  let readBuffer = ""
  const rejectReads = cause => {
    for (const pending of repositoryReads.values()) pending.reject(cause)
    repositoryReads.clear()
  }
  const readResponse = chunk => {
    readBuffer += String(chunk)
    if (Buffer.byteLength(readBuffer, "utf8") > 16 * 1024 * 1024) {
      processFailure ??= issue("tool_policy_read", "protocol_error", "Private repository read exceeds 16 MiB")
      rejectReads(processFailure)
      child.kill()
      return
    }
    for (;;) {
      const end = readBuffer.indexOf("\n")
      if (end < 0) break
      const line = readBuffer.slice(0, end)
      readBuffer = readBuffer.slice(end + 1)
      let packet
      try { packet = JSON.parse(line) }
      catch { packet = null }
      const pending = packet && repositoryReads.get(packet.id)
      if (!pending || packet.kind !== "repository_read_reply"
        || !Object.hasOwn(packet, "error") || !Object.hasOwn(packet, "value")
        || packet.error !== null && !is_hh_error(packet.error)) {
        processFailure ??= issue("tool_policy_read", "protocol_error", "Invalid private repository read response")
        rejectReads(processFailure)
        child.kill()
        return
      }
      repositoryReads.delete(packet.id)
      if (packet.error) pending.reject(packet.error)
      else if (packet.value && typeof packet.value.active === "boolean"
        && (!packet.value.active || Object.hasOwn(packet.value, "value")))
        pending.resolve(packet.value)
      else pending.reject(issue("tool_policy_read", "protocol_error", "Invalid live repository read result"))
    }
  }
  const stdoutLimit = 8192
  let stdout = ""
  child.stderr.on("data", chunk => {
    stderrLine += String(chunk)
    for (;;) {
      const end = stderrLine.indexOf("\n")
      if (end < 0) break
      const line = stderrLine.slice(0, end).trim()
      stderrLine = stderrLine.slice(end + 1)
      try {
        const parsed = JSON.parse(line)
        if (is_hh_error(parsed)) errors.push(parsed)
        else if (is_hh_error(parsed?.error)) errors.push(parsed.error)
      } catch { /* Preserve any non-JSON diagnostics in stderr. */ }
    }
    stderr = (stderr + String(chunk)).slice(-65536)
    stderrLine = stderrLine.slice(-65536)
  })
  const failure = (operation, message, details = []) => {
    if (errors.length === 1 && !processFailure) return errors[0]
    const causes = [...errors, ...(processFailure ? [processFailure] : [])]
    return issue(operation, "dependency_error", message,
      [...details, ...(causes.length ? [] : [{ stderr }])], causes)
  }
  const exited = new Promise(done => {
    child.once("error", cause => { processFailure = original(cause, "tool_dispatch_spawn") })
    child.once("close", (code, signal) => {
      childStatus = { code, signal }
      rejectReads(failure("tool_policy_read", "Workspace Dispatcher exited during a live repository read", [{ code, signal }]))
      if (stderrLine.trim()) {
        try {
          const parsed = JSON.parse(stderrLine.trim())
          if (is_hh_error(parsed)) errors.push(parsed)
          else if (is_hh_error(parsed?.error)) errors.push(parsed.error)
        } catch { /* Already retained as diagnostic text. */ }
      }
      if (ready && !stopping) input.report(failure("tool_dispatch_exit",
        "Workspace Tool Dispatcher service stopped unexpectedly", [{ code, signal }]))
      done(childStatus)
    })
  })
  child.stdin.on("error", cause => {
    if (!stopping) processFailure ??= original(cause, "tool_dispatch_stdin")
  })

  const startup = new Promise((done, fail) => {
    child.once("error", cause => fail(original(cause, "tool_dispatch_spawn")))
    child.once("close", (code, signal) => fail(failure("tool_dispatch_start",
      "Workspace Tool Dispatcher exited before readiness", [{ code, signal }])))
    const onStartupData = chunk => {
      stdout += String(chunk)
      if (Buffer.byteLength(stdout, "utf8") > stdoutLimit) {
        fail(issue("tool_dispatch_start", "protocol_error",
          "Workspace Dispatcher readiness exceeded protocol limit"))
        return
      }
      const end = stdout.indexOf("\n")
      if (end < 0) return
      try {
        const parsed = JSON.parse(stdout.slice(0, end))
        if (!parsed || parsed.type !== "dispatcher_ready"
          || Object.keys(parsed).length !== 1 || stdout.slice(end + 1).trim())
          throw issue("tool_dispatch_start", "protocol_error",
            "Invalid Workspace Dispatcher readiness descriptor")
        ready = true
        child.stdout.off("data", onStartupData)
        child.stdout.on("data", readResponse)
        done()
      } catch (cause) { fail(original(cause, "tool_dispatch_start")) }
    }
    child.stdout.on("data", onStartupData)
  })
  // The child may fail between spawn and the parent pipe write. Retain its
  // six-field rejection before the startup await is installed below.
  void startup.catch(() => {})
  let timer
  try {
    const bootstrap = {
      version: 1, kind: "tool_dispatch_bootstrap",
      rootUrl: input.rootUrl, root: input.root,
      runtimeConfigPath: input.runtimeConfigPath,
      nativeExecutable: input.nativeExecutable,
      ...(input.mcp ? { mcp: input.mcp } : {}),
      terminalDelta: input.terminalDelta,
    }
    await new Promise((done, fail) => {
      child.stdin.write(JSON.stringify(bootstrap) + "\n", cause => cause
        ? fail(original(cause, "tool_dispatch_bootstrap")) : done())
    })
    await Promise.race([startup, new Promise((_, fail) => {
      timer = setTimeout(() => fail(issue("tool_dispatch_start", "timeout",
        "Workspace Dispatcher did not report readiness")), 30000)
    })])
  } catch (cause) {
    stopping = true
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    throw original(cause, "tool_dispatch_start")
  } finally { if (timer) clearTimeout(timer) }

  let closing
  return {
    readRepository(operation, conversationId) {
      if (stopping || childStatus || !ready)
        return Promise.reject(issue("tool_policy_read", "dependency_error", "Dispatcher repository lease is unavailable"))
      const id = randomUUID()
      return new Promise((resolveRead, rejectRead) => {
        repositoryReads.set(id, { resolve: resolveRead, reject: rejectRead })
        child.stdin.write(JSON.stringify({ kind: "repository_read", id, conversationId, operation }) + "\n",
          cause => {
            if (cause && repositoryReads.delete(id)) rejectRead(original(cause, "tool_policy_read"))
          })
      })
    },
    close() {
      if (closing) return closing
      stopping = true
      rejectReads(issue("tool_policy_read", "state_error", "Dispatcher is closing"))
      closing = (async () => {
        child.stdin.end()
        let shutdownTimer
        const graceful = await Promise.race([exited.then(() => true), new Promise(done => {
          shutdownTimer = setTimeout(() => done(false), 30000)
        })])
        if (shutdownTimer) clearTimeout(shutdownTimer)
        if (!graceful) {
          if (child.exitCode === null && child.signalCode === null) child.kill()
          await exited
          throw issue("tool_dispatch_close", "timeout",
            "Workspace Dispatcher did not complete graceful shutdown",
            [childStatus ?? {}], errors)
        }
        if (childStatus.code !== 0 || errors.length || processFailure)
          throw failure("tool_dispatch_close", "Workspace Dispatcher shutdown failed",
            [childStatus])
      })()
      return closing
    },
  }
}
