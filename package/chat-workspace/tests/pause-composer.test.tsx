import { isTextAppearance } from "@hh/desktop-protocol"
import { selectionCore } from '../src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatComposer } from "@hh/chat-ui-react/composer"
import { PersonalizationWorkspace } from "@hh/chat-ui-react/personalization"
import { createUiState } from "../../../backend/src/backend/ui_state.js"
import { createConversationActivityState } from "@hh/chat-presentation-core"

const markup = (pauseState?: "pausing" | "paused" | "resuming") => renderToStaticMarkup(createElement(ChatComposer, { selectionCore,
  composerItems: [], inputBuffer: { push() {} }, pinToBottom() {}, canCancel: true,
  activeSession: { sendId: "send", startedAtMs: 1, prompt: "test", pauseState },
}))

test("active session always has separate Pause and Stop with distinct icons; no Send", () => {
  const html = markup()
  expect(html).toContain('class="chat-composer__session-controls"')
  expect(html).toContain('class="chat-composer__pause"')
  expect(html).toContain('class="chat-composer__cancel"')
  expect(html).toContain('aria-label="Tạm dừng phiên hiện tại"')
  expect(html).toContain('aria-label="Dừng phiên hiện tại"')
  expect(html).toContain('width="4" height="14"') // Pause bars
  expect(html).not.toContain('class="send-button chat-composer__send"')
})

test("pending pause/resume locks Stop and shows spinner exclusively in Pause", () => {
  for (const state of ["pausing", "resuming"] as const) {
    const html = markup(state)
    expect(html).toContain('class="chat-composer__pause"')
    expect(html).toContain('class="chat-composer__cancel"')
    expect(html).toContain('class="chat-composer__send-spinner"')
    expect(html).toMatch(/class="chat-composer__cancel"[^>]*disabled=""/)
    expect(html).toMatch(/class="chat-composer__pause"[^>]*disabled=""/)
    expect(html).not.toContain('d="M8 5v14l11-7z"')
  }
})

test("confirmed paused Session shows Resume on Pause button and keeps Stop disabled", () => {
  const html = markup("paused")
  expect(html).toContain('class="chat-composer__pause"')
  expect(html).toContain('aria-label="Tiếp tục"')
  expect(html).toContain('d="M8 5v14l11-7z"')
  expect(html).not.toContain('class="chat-composer__send-spinner"')
  expect(html).toMatch(/class="chat-composer__cancel"[^>]*disabled=""/)
})

test("idle Composer has exactly one Send; active Composer always has both controls", () => {
  expect(markup()).toContain('class="chat-composer__cancel"')
  const html = renderToStaticMarkup(createElement(ChatComposer, { selectionCore,
    composerItems: [], inputBuffer: { push() {} }, pinToBottom() {},
  }))
  expect(html).toContain('class="send-button chat-composer__send"')
  expect(html).not.toContain('class="chat-composer__cancel"')
  expect(html).not.toContain('class="chat-composer__pause"')
})

test("activity carries native pause metadata through navigation and does not resurrect terminal Sends", () => {
  const state = createConversationActivityState()
  const event = { conversationId: "owner", sendId: "send", status: "running" as const, startedAtMs: 1, prompt: "test" }
  state.observe(event)
  state.observe({ ...event, pauseState: "pausing" })
  state.observe({ ...event, pauseState: "paused" })
  expect(state.running("owner")?.pauseState).toBe("paused")
  state.observe({ ...event, pauseState: "resuming" })
  state.observe(event)
  expect(state.running("owner")?.pauseState).toBeUndefined()
  state.observe({ ...event, status: "completed" })
  state.observe({ ...event, pauseState: "paused" })
  expect(state.isRunning("owner")).toBe(false)
})

test("the retired Stop preference is ignored on loading and removed when saving", async () => {
  const directory = await mkdtemp(join(import.meta.dir, "../../../.verify-audit/pause-preferences-"))
  try {
    await mkdir(join(directory, "tmp"), { recursive: true })
    await writeFile(join(directory, "tmp", "chat-workspace-ui.json"), JSON.stringify({
      preferences: { locale: "en", showTodoList: true, userBubbleColor: "#212225",
        stopBehavior: "pause" },
    }))
    const state = await createUiState(directory, isTextAppearance)
    expect(state.preferences()).not.toHaveProperty("stopBehavior")
    await state.setPreferences(state.preferences())
    expect((await createUiState(directory, isTextAppearance)).preferences()).not.toHaveProperty("stopBehavior")
    const html = renderToStaticMarkup(createElement(PersonalizationWorkspace, {
      initialTab: "session",
    }))
    expect(html).not.toContain('data-stop-behavior')
    expect(html).not.toContain('hh-personalization__stop-picker')
    expect(html).toContain("Số lần thử lại Request tối đa")
    expect(html).not.toContain('<select')
    expect(html).not.toContain('<option')
  } finally { await rm(directory, { recursive: true, force: true }) }
})
