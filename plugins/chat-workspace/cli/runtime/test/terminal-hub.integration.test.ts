import { expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolve } from "node:path"
import { Decoder, Encoder } from "cbor-x"
import { HubChannel } from "@hh/message-hub/channel"
import { createTerminalBridge } from "../src/package/terminal-bridge.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createTerminalDisplayBuffer } from "../../tui/src/terminal/buffers.js"

const repo = resolve(import.meta.dir, "../../../../..")
const executable = resolve(repo, "executable/homegrowth_harness.exe")
const jobOwner = resolve(repo, "executable/job_owner.exe")
const runtimePath = resolve(repo, "configs/runtimev2.toml")
const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
const decoder = new Decoder({ useRecords: false, mapsAsObjects: true })
type Packet = Record<string, unknown>
const record = (value: unknown): value is Packet =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function deadline<T>(operation: Promise<T>, ms: number, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out: " + description)), ms)
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

function exited(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  return new Promise((resolveExit, reject) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }))
    child.once("error", reject)
  })
}

test.skipIf(process.platform !== "win32"
  || process.env.HH_TEST_NATIVE_TERMINAL_HUB !== "1"
  || !existsSync(executable) || !existsSync(jobOwner) || !existsSync(runtimePath))(
  "Host Job contains terminal daemon, cleans an active PTY and leaves no daemon", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "hh-terminal-hub-"))
    const owner = "test-" + randomUUID()
    const name = "hh-terminal-v2-" + owner
    const endpoint = `\\\\.\\pipe\\${name}`
    const commands = `terminal.${owner}.commands`
    const child = spawn(jobOwner, ["--", executable, "--", "terminal_runtime_v2", name], {
      cwd: repo, detached: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    })
    let stderr = ""
    child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-8192) })
    // Establish exit observation before the child can exit during Hub startup.
    const childExit = exited(child)
    // Avoid an unobserved rejection when a startup failure happens early.
    void childExit.catch(() => {})
    let hub: HubChannel | undefined
    const display = createTerminalDisplayBuffer()
    const bridgeErrors: unknown[] = []
    const bridge = createTerminalBridge({
      isError: is_hh_error, normalizeError: normalize_error,
      connectHub: (hubEndpoint, hubExecutable) => HubChannel.connect(hubEndpoint, hubExecutable),
      ownerId: owner, workspace, runtimePath,
      conversationDbPath: resolve(repo, "build", "terminal-hub", owner),
      networkAccess: () => "none",
      displayBuffer: display, onError: error => bridgeErrors.push(error),
    })
    try {
      // Native daemon owns server startup; connect only once it is reachable.
      const until = Date.now() + 8000
      let lastError: unknown
      while (!hub && Date.now() < until && child.exitCode === null) {
        try { hub = await deadline(HubChannel.connect(endpoint, executable), 1500, "Hub connection") }
        catch (error) { lastError = error; await Bun.sleep(100) }
      }
      if (!hub) throw new Error(`Native terminal Hub failed to start: ${String(lastError)}; stderr: ${stderr}`)
      const replyAddress = `terminal.${owner}.reply.${randomUUID()}`
      const replyHandle = await deadline(hub.register(replyAddress), 5000, "register reply address")
      const sendPlan = async (plan: Packet) => {
        const operation = String(plan.operation)
        const requestId = randomUUID()
        const request = {
          version: 1, owner_id: owner, workspace,
          runtime_path: runtimePath,
          conversation_db_path: resolve(repo, "build", "terminal-hub", owner),
          timeout_ms: 0xffffffff, network: "none",
          plan, reply_address: replyAddress, request_id: requestId,
        }
        await deadline(hub!.send(commands, encoder.encode(request), replyAddress), 5000, operation + " send")
        for (;;) {
          const message = await deadline(hub!.receive(replyHandle), 5000, operation + " reply")
          if (message.kind === "receipt") {
            expect(["accepted", "delivered"]).toContain(message.status)
            continue
          }
          expect(message.kind).toBe("data")
          expect(message.address).toBe(replyAddress)
          const response: unknown = decoder.decode(message.payload)
          expect(record(response)).toBe(true)
          if (!record(response)) throw new Error("Invalid terminal response envelope")
          expect(response.request_id).toBe(requestId)
          if (response.ok !== true) throw new Error(`Terminal ${operation} failed: ${JSON.stringify(response.error)}`)
          expect(response.error).toBeNull()
          return response.value
        }
      }
      const listed = await sendPlan({ operation: "terminal_list" })
      expect(record(listed)).toBe(true)
      if (!record(listed)) throw new Error("Invalid terminal list payload")
      expect(listed.terminals).toEqual([])
      const running = await sendPlan({
        operation: "terminal_run", shell: "cmd", executable: "cmd.exe",
        arguments: ["/D", "/Q"], command: "ping -n 25 127.0.0.1 >nul",
        working_directory: workspace, columns: 80, rows: 25,
      })
      expect(record(running)).toBe(true)
      if (!record(running) || typeof running.terminalId !== "string")
        throw new Error("TerminalRun did not return terminalId")
      const terminalLog = resolve(repo, "build", "terminal-hub", owner,
        "terminal_logs", running.terminalId)
      expect(existsSync(terminalLog)).toBe(true)
      const stopped = await sendPlan({ operation: "terminal_shutdown" })
      expect(stopped).toEqual({ stopped: true })
      expect(existsSync(terminalLog)).toBe(false)
      const status = await deadline(childExit, 7000, "resident terminal process exit")
      expect(status).toEqual({ code: 0, signal: null })
      hub.close()
      hub = undefined

      // Host startup with an absent daemon must display no retained metadata.
      bridge.start()
      await Bun.sleep(1150)
      expect(display.snapshot()).toEqual([])
      expect(bridgeErrors).toEqual([])
      bridge.stop()
      // Ensure the exact spawned child is gone; a detached daemon is forbidden.
      expect(child.exitCode).toBe(0)
    } finally {
      bridge.stop()
      hub?.close()
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await deadline(childExit.catch(() => ({ code: null, signal: null })), 4000,
        "terminal cleanup").catch(error => { throw new Error(`${String(error)}; stderr: ${stderr}`) })
      await rm(workspace, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 })
    }
  }, 30000,
)
