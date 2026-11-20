import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { hostError } from "../src/error.js"
import { formatHostError } from "../src/package/format-error.js"

type Exit = { code: number | null; signal: NodeJS.Signals | null; stderr: string; stdout: string }

/** Standalone child probe; no Host bootstrap, renderer or native Hub dependencies. */
async function probe(script: string, signal?: NodeJS.Signals): Promise<Exit> {
  const child = spawn(process.execPath, ["-e", script], {
    cwd: resolve(import.meta.dir, ".."),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stderr = ""
  let stdout = ""
  child.stderr?.on("data", data => { stderr = (stderr + String(data)).slice(-16384) })
  child.stdout?.on("data", data => { stdout = (stdout + String(data)).slice(-16384) })
  const result = new Promise<Exit>((done, reject) => {
    child.once("error", reject)
    child.once("close", (code, actualSignal) => done({ code, signal: actualSignal, stderr, stdout }))
  })
  if (signal) {
    await new Promise<void>((done, reject) => {
      let pending = ""
      const ready = (data: Buffer) => {
        pending += data.toString()
        if (!pending.includes("READY")) return
        child.stdout?.off("data", ready)
        done()
      }
      child.once("error", reject)
      child.stdout?.on("data", ready)
    })
    if (!child.kill(signal)) throw new Error("Cannot deliver SIGINT to child probe")
  }
  return Promise.race([
    result,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        reject(new Error("TUI child-exit probe timed out"))
      }, 5000)
      void result.finally(() => clearTimeout(timer))
    }),
  ])
}

test("child exit signal and code are separate: Ctrl+C cannot be classified using code alone", async () => {
  const child = await probe('process.stdout.write("READY\\n"); setInterval(() => {}, 1000)', "SIGINT")
  // Windows/Bun may translate SIGINT into an OS exit code; retain BOTH fields
  // rather than only the numeric code as Host currently does.
  expect(child.signal === "SIGINT" || child.code !== 0).toBe(true)
  expect(child.signal === null || typeof child.signal === "string").toBe(true)
  expect(child.code === null || typeof child.code === "number").toBe(true)
})

test("stderr diagnostic survives an alternate-screen child that exits with code 1", async () => {
  const child = await probe([
    'process.stdout.write("\\u001b[?1049h\\u001b[2J")',
    'process.stderr.write("TUI bootstrap failed: original native renderer error, code=109\\n")',
    'process.stdout.write("\\u001b[?1049l")',
    'process.exitCode = 1',
  ].join(";"))
  expect(child.code).toBe(1)
  expect(child.signal).toBeNull()
  expect(child.stdout).toContain("\u001b[?1049h")
  expect(child.stderr).toContain("original native renderer error, code=109")
  // With stdio:'inherit', the parent cannot build this diagnostic payload:
  // child.stderr is null, and its console text may disappear in alternate screen.
})

test("unannounced exit 1 is still a failure, even if it happens after UI startup", async () => {
  const child = await probe('process.stderr.write("boom after ready\\n"); process.exitCode=1')
  expect(child.code).toBe(1)
  expect(child.signal).toBeNull()
  expect(child.stderr).toContain("boom after ready")
})

test("actual standalone TUI bootstrap failure preserves its original diagnostic on stderr", async () => {
  const entry = resolve(import.meta.dir, "../../tui/src/chat_container/container.public.tsx")
  const child = spawn(process.execPath, [
    "--preload", "@opentui/solid/preload", entry,
  ], {
    cwd: resolve(import.meta.dir, ".."),
    env: {
      ...process.env,
      HH_TUI_HUB_ENDPOINT: "",
      HH_TUI_HUB_EXECUTABLE: "",
      HH_TUI_CONVERSATION_ID: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  let stderr = ""
  child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-16384) })
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
      child.once("error", reject)
      // 'close', not 'exit': all captured stderr data has been drained.
      child.once("close", (code, signal) => done({ code, signal }))
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        reject(new Error("TUI bootstrap probe timed out"))
      }, 8000)
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
  expect(result.code).toBe(1)
  expect(result.signal).toBeNull()
  expect(stderr).toContain("TUI bootstrap failed:")
  expect(stderr).toContain("TUI requires HH_TUI_HUB_ENDPOINT")
  // The probe owns an 8s deadline; Bun's default 5s must not preempt it.
}, 10_000)

test("OpenTUI's own Ctrl+C handler destroys renderer and exits cleanly in a standalone process", async () => {
  const child = await probe([
    'const { createTestRenderer } = await import("@opentui/core/testing")',
    'const { renderer, mockInput } = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: true })',
    "mockInput.pressCtrlC()",
    "await renderer.closed",
  ].join(";"))
  expect(child.code).toBe(0)
  expect(child.signal).toBeNull()
  expect(child.stderr).toBe("")
})

test("nonzero TUI failure retains original stderr as an HHError nested cause", () => {
  const stderr = "TUI bootstrap failed: renderer validation error\nDetails: original error code=109"
  const error = hostError("tui_exit", "dependency_error", "TUI process exited unexpectedly",
    [{ exit_code: 1, signal: null }], [
      hostError("tui_child", "dependency_error", "TUI process diagnostic", [{ stderr }], [], "tui"),
    ])
  expect(error.source).toBe("host_cli")
  expect(error.data).toEqual([{ exit_code: 1, signal: null }])
  expect(error.causes).toEqual([{
    source: "tui", operation: "tui_child", type: "dependency_error",
    message: "TUI process diagnostic", data: [{ stderr }], causes: [],
  }])
  expect(formatHostError(error)).toContain("original error code=109")
  expect(formatHostError(error)).toContain('"causes"')
})

// Production source contract: Host owns the child lifecycle, TUI owns renderer.
// Capture stderr separately because OpenTUI's alternate screen can conceal it.
const mainPath = resolve(import.meta.dir, "../src/package/host_chat.public.ts")

test("Host retains stderr pipe while TUI exclusively owns terminal stdin/stdout", async () => {
  const source = await readFile(mainPath, "utf8")
  expect(source).toMatch(/stdio:\s*\[\s*["']inherit["']\s*,\s*["']inherit["']\s*,\s*["']pipe["']\s*\]/)
  expect(source).toMatch(/child\.stderr/)
})

test("Host records code, signal and child stderr without reclassifying arbitrary code=1", async () => {
  const source = await readFile(mainPath, "utf8")
  // 'close' is preferable because it waits for the stderr pipe to drain.
  expect(source).toMatch(/child\.once\(\s*["']close["']\s*,\s*\(\s*code\s*,\s*signal\s*\)/)
  // A code=1 with no shutdown intent is a real failure and must not be masked.
  expect(source).toMatch(/(?:exit\.code|exit_code)/)
  expect(source).toMatch(/signal:\s*exit\.signal/)
  expect(source).toMatch(/stderr:\s*exit\.stderr/)
  expect(source).toContain("tui_exit")
  expect(source).toMatch(/if\s*\(exit\.code\s*!==\s*0\)\s*throw\s+hostError\(\s*["']tui_exit["']/)
})

test("Host Ctrl+C requests terminal cleanup before releasing the Job-owned process tree", async () => {
  const source = await readFile(mainPath, "utf8")
  expect(source).toContain('process.on("SIGINT", onShutdownSignal)')
  expect(source).toContain('process.on("SIGTERM", onShutdownSignal)')
  const cleanup = source.indexOf("await terminalBridge?.shutdown()")
  const terminateTui = source.indexOf("tui.process.kill()")
  expect(cleanup).toBeGreaterThan(0)
  expect(terminateTui).toBeGreaterThan(cleanup)
})
