import { createChatSendOwner } from "../../../package/chat-client/src/send.public.js"
import { error as desktopError } from "@hh/desktop-protocol"
import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import { composerAvailability } from "../../../package/chat-client/src/composer.public.js"
import { createUiSendOwner } from "../../../package/chat-workspace/src/ui/send_owner.js"

const choices = [
  { kind: "model" as const, id: "model_id", label: "Model", models: [
    { model_id: "model-a", name: "Model A", provider: "fixture" },
  ] },
  { id: "filesystem_mode", label: "File access", placement: "permission" as const,
    options: [{ value: "workspace_rw_deny", label: "Workspace only" }] },
]
const render = (restored: boolean, running: boolean) => {
  const state = composerAvailability(restored, running)
  return renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={createChatRenderBuffer()}
    inputBuffer={{ push() {} }} composerItems={choices}
    addPanelItems={[{ id: "attach", label: "Attach", icon: "plus" }]}
    onAddPanelSelect={() => {}}
    activeSession={running ? { sendId: "native-send", startedAtMs: 1, prompt: "Task" } : null}
    canSend={state.canSend} canCancel={state.canCancel} composerLoading={state.loading}/>)
}

test("switching into a RUNNING Session leaves composer, +, permissions, model and Stop enabled before restoration", () => {
  expect(composerAvailability(false, true)).toEqual({ loading: false, canSend: true, canCancel: true })
  const html = render(false, true)
  expect(html).not.toMatch(/<textarea[^>]*disabled=""/)
  for (const control of ["chat-composer__add", "chat-composer__sandbox", "chat-composer__model",
    "chat-composer__cancel"]) {
    expect(html).toContain(`class="${control}"`)
    expect(html).not.toMatch(new RegExp(`class="${control}"[^>]*disabled=""`))
  }
  expect(html).toContain('aria-label="Dừng phiên hiện tại"')
  expect(html).not.toContain('aria-label="Send message"')
})

test("an inactive conversation may wait for its settings; a restored active Session is also interactive", () => {
  expect(composerAvailability(false, false)).toEqual({ loading: true, canSend: false, canCancel: false })
  expect(render(false, false)).toMatch(/<textarea[^>]*disabled=""/)
  expect(composerAvailability(true, true)).toEqual({ loading: false, canSend: true, canCancel: true })
  expect(render(true, true)).not.toMatch(/<textarea[^>]*disabled=""/)
})

test("renderer keeps the composer instance while a switch restores settings, and intervention skips deferred permission writes", async () => {
  const source = readFileSync(new URL(
    "../../../package/chat-workspace/src/ui/runtime.public.tsx", import.meta.url), "utf8")
  expect(source).toContain("composerSelectionKey={view.viewId}")
  expect(source).toContain("composerLoading={composerAvailabilityState.loading}")
  expect(source).toContain("canSend={composerAvailabilityState.canSend && !undoLocked[view.owner]")
  expect(source).toContain("&& (!vendorId || selectionAvailable)}")
  expect(source).toContain("sendOwner.dispatch(input,")
  const calls: unknown[] = []
  const unexpected = () => { throw Error("Intervention must not start or persist another Send") }
  const owner = createUiSendOwner({ getItem: () => null, setItem: unexpected }, unexpected ,desktopError, createChatSendOwner)
  const accepted = await owner.dispatch({ type: "send", id: "draft-1", conversationId: "active",
    text: "Follow-up", items: { model_id: "must-not-forward" } }, {
    current: () => ({ owner: "active", viewId: "restoring" }),
    running: () => ({ sendId: "native-send" }), isRunning: () => true,
    optimistic: unexpected, optimisticCancel: unexpected,
    request: async request => { calls.push(request); return true },
    waitAccess: unexpected, status: unexpected, clearStatus: unexpected,
    onNewSend: unexpected, report: unexpected,
  })
  expect(accepted).toBe(true)
  expect(calls).toEqual([{ method: "queue_draft", input: {
    id: "draft-1", conversationId: "active", text: "Follow-up",
  } }])

  const composer = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.tsx", import.meta.url), "utf8")
  // While active the composer consistently offers Pause and Stop even if a
  // follow-up is typed; ordinary Send is restored after Session completion.
  expect(composer).toContain('className="chat-composer__session-controls"')
  expect(composer).toContain('className="chat-composer__pause"')
  expect(composer).toContain('const userSelected = useRef(new Set<string>())')
})
