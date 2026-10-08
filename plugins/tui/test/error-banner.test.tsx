/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { createChatContainer, createChatRenderBuffer, createErrorBanner } from "../src/index.js"
import { ErrorBanner } from "../src/error_banner/index.js"
import { copyClipboardText } from "../src/error_banner/clipboard.js"

test("OSC52 denial falls back to native clipboard with the exact raw error", async () => {
  const original = JSON.stringify({
    message: "Không hợp lệ 🐳",
    causes: [{ data: [{ value: "line 1\nline 2" }] }],
  }, null, 2)
  const nativeCalls: string[] = []
  expect(await copyClipboardText(original, () => false, async (raw) => {
    nativeCalls.push(raw)
    return true
  })).toBe(true)
  expect(nativeCalls).toEqual([original])
  expect(await copyClipboardText(original, () => true, async () => {
    throw new Error("native should not be used")
  })).toBe(true)
  expect(await copyClipboardText(original, () => {
    throw new Error("OSC52 unavailable")
  }, async (raw) => {
    nativeCalls.push(raw)
    return true
  })).toBe(true)
  expect(nativeCalls).toEqual([original, original])
  expect(await copyClipboardText(original, () => false, async () => false)).toBe(false)
})

test("banner copy waits for native completion, permits retry, and ignores an old result", async () => {
  const banner = createErrorBanner()
  const copied: string[] = []
  let resolveOld!: (result: boolean) => void
  const oldResult = new Promise<boolean>((resolve) => { resolveOld = resolve })
  let callCount = 0
  const ui = await testRender(() => <ErrorBanner
    banner={banner}
    copyToClipboard={async (raw) => {
      copied.push(raw)
      return ++callCount === 1 ? oldResult : callCount === 2 ? false : true
    }}
  />, { width: 100, height: 14 })

  try {
    banner.show("First", "old raw", "error")
    await ui.renderOnce()
    let copy = ui.renderer.root.findDescendantById("chat-error-banner-copy")!
    await ui.mockMouse.click(copy.x + 2, copy.y)
    await ui.renderOnce()
    expect(copied).toEqual(["old raw"])
    expect(ui.captureCharFrame()).toContain("Copying")
    // Repeated clicks do not start another clipboard operation while copying.
    await ui.mockMouse.click(copy.x + 2, copy.y)
    expect(copied).toEqual(["old raw"])

    banner.show("Second", "new raw", "error")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Copy raw")
    resolveOld(true)
    await Bun.sleep(1)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain("✓ Copied")

    copy = ui.renderer.root.findDescendantById("chat-error-banner-copy")!
    await ui.mockMouse.click(copy.x + 2, copy.y)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Copy unavailable")
    // Native copy becomes available: a second click must be allowed.
    await ui.mockMouse.click(copy.x + 2, copy.y)
    await ui.renderOnce()
    expect(copied).toEqual(["old raw", "new raw", "new raw"])
    expect(ui.captureCharFrame()).toContain("✓ Copied")
  } finally {
    banner.dispose()
    ui.renderer.destroy()
  }
})

test("banner shows one status at a time and expires exactly 10 seconds after the latest show", () => {
  let nextTimer = 1
  const scheduled = new Map<number, { run(): void; ms: number }>()
  const banner = createErrorBanner({
    set(callback, ms) {
      const id = nextTimer++
      scheduled.set(id, { run: callback, ms })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clear(value) { scheduled.delete(value as unknown as number) },
  })

  const observed: Array<string | null> = []
  const stop = banner.subscribe((value) => observed.push(value?.summary ?? null))
  banner.show("Warning", "{\"message\":\"a\"}", "waring")
  expect(banner.current()).toMatchObject({ summary: "Warning", status: "waring" })
  expect([...scheduled.values()].map((value) => value.ms)).toEqual([10000])

  banner.show("Success", "full raw payload", "success")
  expect(scheduled.has(1)).toBe(false)
  expect(banner.current()).toMatchObject({ summary: "Success", raw: "full raw payload" })
  expect(observed).toEqual(["Warning", "Success"])

  banner.show("Error", "raw error", "error")
  const latest = [...scheduled.values()][0]!
  expect(latest.ms).toBe(10000)
  latest.run()
  expect(banner.current()).toBeNull()
  stop()
  banner.dispose()
})

test("OpenCode-style top-right toast has split borders and copies exactly raw", async () => {
  const banner = createErrorBanner()
  const renderBuffer = createChatRenderBuffer([{ type: "user", content: "main transcript" }])
  const sent: string[] = []
  const raw = JSON.stringify({
    source: "provider", message: "request failed",
    causes: [{ message: "HTTP 500", data: [{ body: "the complete response" }] }],
  })
  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
    errorBanner: banner,
  }), { width: 100, height: 20 })

  try {
    ui.renderer.copyToClipboardOSC52 = (value) => {
      sent.push(value)
      return true
    }
    await ui.renderOnce()
    expect(ui.renderer.root.findDescendantById("chat-error-banner")).toBeUndefined()

    const changes: string[] = []
    const unsubscribe = renderBuffer.subscribe((change) => changes.push(change.type))
    const before = [...renderBuffer.snapshot()]
    renderBuffer.push({ type: "error_banner", summary: "Summary failed", raw, status: "error" })
    await ui.renderOnce()
    expect(changes).toEqual(["error_banner"])
    expect(renderBuffer.snapshot()).toEqual(before)
    expect(banner.current()).toMatchObject({ summary: "Summary failed", raw })
    unsubscribe()
    expect(ui.captureCharFrame()).toContain("Summary failed")
    expect(ui.captureCharFrame()).toContain("Copy raw")
    expect(ui.captureCharFrame()).toContain("┃")
    expect(ui.renderer.root.findDescendantById("chat-scroll")).toBeDefined()

    const surface = ui.renderer.root.findDescendantById("chat-error-banner")!
    const copy = ui.renderer.root.findDescendantById("chat-error-banner-copy")!
    expect(surface.y).toBe(2)
    expect(surface.x + surface.width).toBe(98)
    expect(surface.width).toBeLessThanOrEqual(60)
    await ui.mockMouse.click(copy.x + 2, copy.y)
    await ui.renderOnce()
    expect(sent).toEqual([raw])
    expect(ui.captureCharFrame()).toContain("✓ Copied")

    // Ignore repeat clicks while the tick is visible.
    await ui.mockMouse.click(copy.x + 2, copy.y)
    expect(sent).toEqual([raw])

    await Bun.sleep(2100)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Copy raw")
    expect(ui.captureCharFrame()).not.toContain("✓ Copied")

    await ui.mockMouse.click(copy.x + 2, copy.y)
    await ui.renderOnce()
    expect(sent).toEqual([raw, raw])
    expect(ui.captureCharFrame()).toContain("✓ Copied")

    renderBuffer.push({ type: "error_banner", summary: "Check config", raw: "warning raw", status: "warning" })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Warning")
    expect(ui.captureCharFrame()).toContain("Check config")
    expect(ui.captureCharFrame()).not.toContain("✓ Copied")

    renderBuffer.push({ type: "error_banner", summary: "Saved changes", raw: "success raw", status: "success" })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Success")
    expect(ui.captureCharFrame()).toContain("Saved changes")

    banner.dismiss()
    await ui.renderOnce()
    expect(ui.renderer.root.findDescendantById("chat-error-banner")).toBeUndefined()
  } finally {
    banner.dispose()
    ui.renderer.destroy()
  }
})

test("ChatContainer creates its own banner when only renderBuffer is supplied", async () => {
  const renderBuffer = createChatRenderBuffer([{ type: "reply", content: "Chat history" }])
  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
  }), { width: 100, height: 20 })
  try {
    await ui.renderOnce()
    renderBuffer.push({
      type: "error_banner",
      summary: "Provider rejected request",
      raw: '{"source":"provider"}',
      status: "error",
    })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Provider rejected request")
    expect(ui.renderer.root.findDescendantById("chat-error-banner")).toBeDefined()
    expect(renderBuffer.snapshot()).toEqual([{ type: "reply", content: "Chat history" }])
  } finally {
    ui.renderer.destroy()
  }
})
