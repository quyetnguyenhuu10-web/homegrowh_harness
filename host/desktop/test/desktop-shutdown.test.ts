import { expect, test } from "bun:test"
import { createDesktopShutdown } from "../src/desktop_shutdown.owner.js"

const flush = async () => { await Promise.resolve(); await Promise.resolve() }

test("first native Close hides the window immediately and owns the complete shutdown", async () => {
  const events: string[] = []
  let finishCleanup: (() => void) | undefined
  const cleanup = new Promise<void>(done => { finishCleanup = done })
  let lifecycle: ReturnType<typeof createDesktopShutdown>
  lifecycle = createDesktopShutdown({
    requestQuit() {
      events.push("app.quit")
      // Electron emits before-quit synchronously during app.quit().
      lifecycle.onBeforeQuit({ preventDefault() { events.push("preventQuit") } })
    },
    hideWindow() { events.push("hide") },
    async cleanup() { events.push("cleanup"); await cleanup },
    report() { events.push("report") },
    exit() { events.push("app.exit") },
  })
  const close = () => lifecycle.onWindowClose({ preventDefault() { events.push("preventClose") } })
  close()
  expect(events).toEqual(["preventClose", "app.quit", "preventQuit", "hide", "cleanup"])
  expect(lifecycle.isShuttingDown()).toBe(true)
  close()
  lifecycle.onBeforeQuit({ preventDefault() { events.push("preventQuit") } })
  expect(events).toEqual(["preventClose", "app.quit", "preventQuit", "hide",
    "cleanup", "preventClose", "preventQuit"])
  finishCleanup?.()
  await flush()
  expect(events.at(-1)).toBe("app.exit")
  expect(events.filter(e => e === "cleanup")).toHaveLength(1)
  expect(events.filter(e => e === "app.quit")).toHaveLength(1)
  expect(events).not.toContain("report")
})

test("shutdown reports original cleanup failure once, then still exits", async () => {
  const cause = { source: "plugin", operation: "close", type: "io_error",
    message: "Original extension failure", data: [{ code: 5 }], causes: [] }
  const reported: unknown[] = []
  let exited = 0
  const lifecycle = createDesktopShutdown({
    requestQuit() {},
    hideWindow() {},
    cleanup: async () => { throw cause },
    report: error => { reported.push(error) },
    exit: () => { ++exited },
  })
  lifecycle.onBeforeQuit({ preventDefault() {} })
  await flush()
  expect(reported).toEqual([cause])
  expect(exited).toBe(1)
})
