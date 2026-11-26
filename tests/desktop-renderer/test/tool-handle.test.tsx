import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { afterAll, beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { toolFixtures } from "../demo/tool-fixtures.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createToolHandle } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_handle.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

const previousLocale = getLocale()
beforeAll(() => setLocale("en"))
afterAll(() => setLocale(previousLocale))

const ui = (buffer: ReturnType<typeof createChatRenderBuffer>) =>
  renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }}/>)

test("all UI tool types can start, update and finish on the same row ID", () => {
  for (const item of toolFixtures) {
    if (item.type !== "tool" || !item.id) continue
    const buffer = createChatRenderBuffer()
    const changes: string[] = []
    const unsubscribe = buffer.subscribe((change) => changes.push(change.type))
    const handle = createToolHandle(buffer, { ...item, id: item.id }, 12_000)
    expect(buffer.snapshot()).toHaveLength(1)
    expect(buffer.snapshot()[0]).toMatchObject({ id: item.id, lifecycle: { status: "running", startedAtMs: 12_000 } })
    expect(ui(buffer)).toContain('data-tool-status="running"')
    expect(ui(buffer)).toContain('data-tool-sweep="active"')
    expect(handle.update({})).toBe(true)
    expect(handle.finish({}, 15_000)).toBe(true)
    expect(handle.finish()).toBe(false)
    expect(handle.update({})).toBe(false)
    expect(buffer.snapshot()).toHaveLength(1)
    expect(buffer.snapshot()[0]).toMatchObject({ id: item.id,
      lifecycle: { status: "completed", startedAtMs: 12_000, finishedAtMs: 15_000 } })
    expect(ui(buffer)).toContain('data-tool-status="completed"')
    // Restored completed rows have no active sweep. Only a mounted running→completed
    // transition plays the accelerated last pass.
    expect(ui(buffer)).not.toContain('data-tool-sweep="active"')
    // An empty progress patch is accepted but must not repaint the same row.
    expect(changes).toEqual(["append", "update"])
    unsubscribe()
  }
})

test("Cancel handle updates the same separator row and stops the running scan on completion", () => {
  const buffer = createChatRenderBuffer()
  const changes: string[] = []
  buffer.subscribe(change => changes.push(change.type))
  const handle = createToolHandle(buffer, {
    id: "cancel:session-1", type: "tool", name: "cancel", payload: { status: "running" },
  }, 1000)
  expect(buffer.snapshot()).toHaveLength(1)
  const running = ui(buffer)
  expect(running).toContain('data-row-id="cancel:session-1"')
  expect(running).toContain('data-tool-status="running"')
  expect(running).toContain('class="tool-row cancel-tool" data-status="running"')
  expect(running).toContain("Stopping session")
  expect(handle.finish({}, 2000)).toBe(true)
  expect(handle.finish({}, 3000)).toBe(false)
  expect(buffer.snapshot()).toHaveLength(1)
  expect(buffer.snapshot()[0]).toMatchObject({
    id: "cancel:session-1", name: "cancel", payload: { status: "completed" },
    lifecycle: { status: "completed", startedAtMs: 1000, finishedAtMs: 2000 },
  })
  const completed = ui(buffer)
  expect(completed).toContain('data-row-id="cancel:session-1"')
  expect(completed).toContain('class="tool-row cancel-tool" data-status="completed"')
  expect(completed).toContain("Session stopped")
  expect(completed).not.toContain("Stopping session")
  expect(completed).not.toContain('data-tool-status="running"')
  expect(changes).toEqual(["append", "update"])

  const second = createToolHandle(buffer, {
    id: "cancel:session-2", type: "tool", name: "cancel", payload: { status: "running" },
  }, 3000)
  expect(second.finish({}, 3500)).toBe(true)
  expect(ui(buffer)).toContain("Session stopped")
  expect(ui(buffer)).not.toContain("Failed to stop session")
  expect(buffer.snapshot()).toHaveLength(2)
})

test("Read shows basename only, Edit and Write expose their diffs after receiving a result", () => {
  const buffer = createChatRenderBuffer()
  const read = createToolHandle(buffer, { id: "read-1", type: "tool", name: "read",
    payload: { path: "src/secret.ts", start: 1, offset: 0, limit: 100, status: "running", output: "SECRET_CONTENT" } }, 1000)
  const edit = createToolHandle(buffer, { id: "edit-1", type: "tool", name: "edit",
    payload: { path: "src/old.ts" } }, 1000)
  const write = createToolHandle(buffer, { id: "write-1", type: "tool", name: "write",
    payload: { path: "src/new.ts" } }, 1000)
  const before = ui(buffer)
  expect(before).toContain('data-tool-status="running"')
  expect(before).toContain("src/secret.ts")
  expect(before).not.toContain("start:")
  expect(before).not.toContain("offset: 0")
  expect(before).toContain('data-tool-icon="book-open-3"')
  expect(before).toContain('data-tool-icon="pencil-animated"')
  expect(before).not.toContain("SECRET_CONTENT")
  expect(before).not.toContain("edit-tool__stats")
  expect(before).not.toContain("write-tool__added")
  expect(before).not.toContain("file-diff-bubble")
  expect(before).not.toContain("edit-tool__chevron")
  expect(before).not.toContain("write-tool__chevron")

  expect(read.finish({}, 2200)).toBe(true)
  expect(edit.finish({ oldContent: "const x=1", newContent: "const x=2", success: true }, 2500)).toBe(true)
  expect(write.finish({ content: "const done=true\n", success: true }, 2800)).toBe(true)
  const after = ui(buffer)
  expect(after).not.toContain('data-tool-status="running"')
  expect(after).not.toContain("Read failed")
  expect(after).toContain("edit-tool__stats")
  expect(after).toContain("write-tool__added")
  expect(after).toContain("edit-tool__chevron")
  expect(after).toContain("write-tool__chevron")
  expect(after).not.toContain("SECRET_CONTENT")
  expect(buffer.snapshot()).toHaveLength(3)
})

test("Compaction, Shell and TerminalRun/Write display the frozen handle duration", () => {
  const buffer = createChatRenderBuffer()
  const start = 10_000
  const compact = createToolHandle(buffer, { id: "compact-1", type: "tool", name: "summary",
    payload: { status: "running" } }, start)
  const shell = createToolHandle(buffer, { id: "shell-1", type: "tool", name: "shell",
    payload: { command: "bun test", output: "" } }, start)
  const alias = createToolHandle(buffer, { id: "shell-alias-1", type: "tool", name: "Shell",
    payload: { command: "bun test --watch" } }, start)
  const run = createToolHandle(buffer, { id: "run-1", type: "tool", name: "TerminalRun",
    payload: { action: "run", arguments: { command: "pwd" }, result: null, success: true } }, start)
  const write = createToolHandle(buffer, { id: "terminal-write-1", type: "tool", name: "TerminalWrite",
    payload: { action: "write", arguments: { command: "echo ok" }, result: null, success: true } }, start)
  const glob = createToolHandle(buffer, { id: "glob-1", type: "tool", name: "glob",
    payload: { pattern: "*.ts", path: "src", success: true, result: null } }, start)
  expect(compact.finish({}, 15_200)).toBe(true)
  expect(shell.update({ output: "\u001b[32mPASS\u001b[0m" })).toBe(true)
  expect(alias.update({ output: "\u001b[36mRunning\u001b[0m" })).toBe(true)
  expect(shell.finish({}, 15_200)).toBe(true)
  expect(alias.finish({}, 15_200)).toBe(true)
  expect(run.finish({ result: { output: "OK" } }, 15_200)).toBe(true)
  expect(write.finish({ result: { output: "ok" } }, 15_200)).toBe(true)
  expect(glob.finish({}, 15_200)).toBe(true)
  const finished = ui(buffer)
  expect(finished).toContain("Context compressed (5s)")
  expect(finished.match(/Ran command for 5s/g)).toHaveLength(4)
  expect(finished).not.toContain("Running command for")
  expect(finished).not.toContain("Glob for 5s")
  expect(finished).not.toContain('data-tool-status="running"')
})

test("Shell renders live running seconds and freezes on completion without a description", () => {
  const buffer = createChatRenderBuffer()
  const start = Date.now() - 2100
  const handle = createToolHandle(buffer, {
    id: "shell-live", type: "tool", name: "Shell",
    payload: { command: "bun test --watch", output: "", description: "Should remain hidden" },
  }, start)
  const running = ui(buffer)
  expect(running).toContain('data-tool-status="running"')
  expect(running).toContain("Running command for 2s")
  expect(running).toContain('class="shell-tool__detail" title="bun test --watch">bun test --watch</span>')
  expect(running).not.toContain("Should remain hidden")
  expect(handle.update({ output: "\u001b[32mPASS\u001b[0m" })).toBe(true)
  expect(handle.finish(undefined, start + 4200)).toBe(true)
  const completed = ui(buffer)
  expect(completed).toContain("Ran command for 4s")
  expect(completed).not.toContain("Running command for")
  expect(completed).not.toContain('data-tool-status="running"')
  expect(buffer.snapshot()).toHaveLength(1)
})

test("tool handle refuses row replacement, trimming, collisions, and double completion", () => {
  const buffer = createChatRenderBuffer()
  const handle = createToolHandle(buffer, { id: "a", type: "tool", name: "write", payload: { path: "x.ts" } }, 1000)
  expect(() => createToolHandle(buffer, { id: "a", type: "tool", name: "read", payload: { path: "x" } })).toThrow()
  expect(() => createToolHandle(buffer, { id: "", type: "tool", name: "write", payload: { path: "x" } })).toThrow()
  expect(() => createToolHandle(buffer, { id: "b", type: "tool", name: "write", payload: { path: "x" } }, -1)).toThrow()
  expect(() => handle.finish({}, 999)).toThrow(RangeError)
  buffer.update("a", { id: "a", type: "reply", content: "Other owner" })
  expect(handle.finish()).toBe(false)
  expect(buffer.snapshot()[0]).toMatchObject({ type: "reply" })
  const other = createToolHandle(buffer, { id: "b", type: "tool", name: "write", payload: { path: "b.ts" } }, 1000)
  buffer.trimEnd(1)
  expect(other.finish()).toBe(false)
})

test("running gradient is one continuous heading sweep rather than one animation per text span", () => {
  const styles = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/styles.css"), "utf8")
  expect(styles).toContain('.tool-sweep[data-tool-sweep="active"] :is(')
  expect(styles).toContain(".shell-tool__heading")
  expect(styles).toContain(".edit-tool__heading")
  expect(styles).toContain(".write-tool__heading")
  expect(styles).toContain(".tool-heading__primary")
  expect(styles).toContain("background-clip: text")
  expect(styles).not.toContain('.read-tool[data-status="running"]')
  expect(styles).toContain("animation: tool-heading-sweep var(--tool-sweep-pass) linear infinite")
  expect(styles).toContain("100% { background-position: calc(100% + var(--tool-sweep-band))")
  expect(styles).not.toContain("tool-running-text-scan")
  expect(styles).toContain("prefers-reduced-motion: reduce")
  const row = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/container.public.tsx"), "utf8")
  expect(row).toContain("animation.updatePlaybackRate(speed)")
  expect(row).toContain("getBoundingClientRect().width")
  expect(row).toContain("runningSweepPlaybackRate(")
  expect(row).toContain("finishSweepPlaybackRate(")
  expect(row).toContain("remainingSweepMs(")
  expect(row).toContain("animationiteration")
})

test("View image uses the same single-heading sweep and running-to-completed handle as other tools", () => {
  const buffer = createChatRenderBuffer()
  const payload = { requestedImages: [{ path: "A screenshot" }],
    images: [{ src: "data:image/png;base64,iVBORw0KGgo=" }] }
  const image = createToolHandle(buffer, {
    id: "image-1", type: "tool", name: "view_image", payload,
  }, 1000)
  const running = ui(buffer)
  expect(running).toContain('data-row-id="image-1"')
  expect(running).toContain('data-tool-status="running"')
  expect(running).toContain('data-tool-sweep="active"')
  expect(running).toContain('class="tool-row view-image-tool tone-running"')
  expect(running).toContain('<span class="tool-heading__primary"><span class="tool-title">View image</span></span>')
  expect(running).toContain('alt="A screenshot"')
  expect(image.finish({}, 1500)).toBe(true)
  const finished = ui(buffer)
  expect(finished).toContain('data-row-id="image-1"')
  expect(finished).toContain('data-tool-status="completed"')
  expect(finished).toContain('class="tool-row view-image-tool tone-neutral"')
  expect(finished).not.toContain('data-tool-sweep="active"')
  expect(finished).toContain('alt="A screenshot"')
  expect(buffer.snapshot()).toHaveLength(1)

  // Running on an already-mounted row keeps the existing CSS animation.
  // The shared RenderToolRow takes over when the tool result arrives:
  // animation.updatePlaybackRate(speed) plays the remaining sweep.
  const source = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/container.public.tsx"), "utf8")
  expect(source).toContain('item.name === "webfetch" || item.name === "view_image"')
  expect(source).toContain("animation.updatePlaybackRate(speed)")
})
