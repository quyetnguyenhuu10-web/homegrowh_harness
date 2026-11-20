import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import { ComposerToolTray } from
  "../../../package/chat-ui-react/src/presentation/chat_container/composer_tool_tray.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"
import { getTodoListVisible, setTodoListVisible } from
  "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"
import type { TodoTask } from "../../../package/chat-ui-react/src/presentation/tool_renderer.types.js"
import type { ChatQueuedDrafts, ExtensionDeployApprovalView, WorkspaceAccessApprovalView } from
  "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const css = readFileSync(new URL(
  "../../../package/chat-ui-react/src/presentation/chat_container/composer_tool_tray.css", import.meta.url), "utf8")
const tasks: readonly TodoTask[] = [{ content: "Kiểm tra quyền", status: "in_progress", priority: "medium" }]
const approvals: readonly WorkspaceAccessApprovalView[] = [{
  requestId: "permission-one", conversationId: "conversation", sendId: "send",
  toolCallId: "call", path: "D:\\outside",
}]
const extensionApprovals: readonly ExtensionDeployApprovalView[] = [{
  requestId: "extension-one", conversationId: "conversation", sendId: "send",
  toolCallId: "call-extension", extensionId: "sample-extension", install: true,
}]
const queuedDrafts: ChatQueuedDrafts = {
  drafts: [1, 2, 3].map(id => ({
    type: "send" as const, id: String(id), conversationId: "conversation", text: "Tin chờ " + id,
    items: {}, status: "queued" as const,
  })),
  onRemove() {},
  onConfirm() {},
}
const render = (props: Partial<Parameters<typeof ComposerToolTray>[0]> = {}) =>
  renderToStaticMarkup(<ComposerToolTray approvals={[]} {...props}/>)

test("secondary composer bar has no DOM or reserved height when all content is empty", () => {
  const html = render()
  expect(html).toBe("")
  expect(render({ tasks: [], approvals: [], extensionApprovals: [],
    queuedDrafts: { ...queuedDrafts, drafts: [], confirmed: [] } })).toBe("")
})

test("Agent request appears immediately, without permanent pill controls", () => {
  const html = render({ approvals })
  expect(html).not.toContain('class="composer-tool-pill__item"')
  expect(html).toContain('class="composer-tool-tray__bar"')
  expect(html).toContain('data-panel="approval"')
  expect(html).toContain('class="workspace-access-prompt"')
  expect(html).not.toContain('class="todo-write-popup"')
  expect(html).not.toContain('data-panel="extension"')
  expect(html).not.toContain('data-panel="queued-messages"')
})

test("Todo, agent permission and extension deploy independently mount their content", () => {
  const html = render({ tasks, approvals, extensionApprovals })
  expect(html.indexOf('data-panel="approval"')).toBeLessThan(html.indexOf('data-panel="extension"'))
  expect(html.indexOf('data-panel="extension"')).toBeLessThan(html.indexOf('data-panel="todo"'))
  expect(html).toContain('data-tool-name="RequestWorkspaceAccess"')
  expect(html).toContain('data-tool-name="ExtensionDeploy"')
  expect(html).toContain('class="todo-write-popup"')
})

test("completed Todo lists remain inspectable without a notification pill", () => {
  const html = render({ tasks: [{ content: "Đã xử lý", status: "completed", priority: "low" }] })
  expect(html).toContain('data-panel="todo"')
  expect(html).toContain('data-status="completed"')
  expect(html).not.toContain("composer-tool-pill__notice")
})

test("queued drafts mount directly, with a header count and no pill", () => {
  const html = render({ queuedDrafts })
  expect(html).toContain('aria-label="Tin nhắn chờ"')
  expect(html).toContain('class="composer-tool-tray__queue-count">3</span>')
  expect(html).toContain('class="composer-draft-queue"')
  expect(html).not.toContain("composer-tool-pill__item")
  const empty = render({ queuedDrafts: { ...queuedDrafts, drafts: [] } })
  expect(empty).toBe("")
  // A confirmed send is still visible even after the active queue is empty.
  const confirmed = render({ queuedDrafts: { ...queuedDrafts, drafts: [],
    confirmed: [{ ...queuedDrafts.drafts[0]!, status: "confirmed" }] } })
  expect(confirmed).toContain('class="composer-tool-tray__bar"')
  expect(confirmed).toContain('data-panel="queued-messages"')
  expect(confirmed).toContain('class="composer-tool-tray__queue-count">0</span>')
})

test("Todo visibility applies immediately and its panel collapses without clearing tasks", async () => {
  const previous = getTodoListVisible()
  const win = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const former = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? win
      : win[key as keyof Window] })
  const mount = win.document.createElement("div")
  win.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  try {
    setTodoListVisible(true)
    await act(async () => { root.render(<ComposerToolTray approvals={[]} tasks={tasks}/>) })
    expect(mount.querySelector(".todo-write-popup__task")?.textContent).toContain("Kiểm tra quyền")
    expect(mount.querySelectorAll('[data-panel="todo"] button.composer-tool-tray__queue-header')).toHaveLength(1)
    await act(async () => { mount.querySelector<HTMLElement>(
      '[data-panel="todo"] .composer-tool-tray__queue-title')!.click() })
    expect(mount.querySelector('[data-panel="todo"]')).not.toBeNull()
    expect(mount.querySelector(".todo-write-popup")).toBeNull()
    expect(mount.querySelector('[data-panel="todo"] .composer-tool-tray__queue-header')
      ?.getAttribute("aria-expanded")).toBe("false")
    await act(async () => { mount.querySelector<HTMLElement>(
      '[data-panel="todo"] .composer-tool-tray__queue-close')!.click() })
    expect(mount.querySelector(".todo-write-popup__task")?.textContent).toContain("Kiểm tra quyền")
    await act(async () => { setTodoListVisible(false) })
    expect(mount.querySelector(".composer-tool-tray")).toBeNull()
    await act(async () => { setTodoListVisible(true) })
    expect(mount.querySelector('[data-panel="todo"]')).not.toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    setTodoListVisible(previous)
    for (const [key, descriptor] of former) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await win.happyDOM.close()
  }
})

test("queued messages can collapse and expand without unmounting the tray", async () => {
  const window = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "CustomEvent", "ResizeObserver",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "ResizeObserver" ? class {
      observe() {} unobserve() {} disconnect() {}
    } : key === "window" ? window
      : window[key as keyof Window],
  })
  const initial = getLocale()
  setLocale("en")
  const mount = window.document.createElement("div")
  window.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const calls: string[] = []
  try {
    await act(async () => { root.render(<ComposerToolTray approvals={[]} queuedDrafts={{
      ...queuedDrafts, drafts: [queuedDrafts.drafts[0]!],
      onRemove: id => { calls.push("remove:" + id) },
      onConfirm: id => { calls.push("confirm:" + id) },
      onEdit: (id, text) => { calls.push("edit:" + id + ":" + text) },
    }}/>) })
    expect(mount.querySelectorAll(".composer-tool-pill__item")).toHaveLength(0)
    let popup = mount.querySelector(".composer-tool-tray__popup--queue")!
    expect(popup).not.toBeNull()
    expect(popup.textContent).toContain("Only sent when you confirm during an active Agent session")
    expect(popup.querySelector(".composer-tool-tray__queue-count")?.textContent).toBe("1")
    expect(popup.querySelectorAll(".composer-draft-queue__actions button")).toHaveLength(3)
    expect(popup.querySelectorAll("button.composer-tool-tray__queue-header")).toHaveLength(1)
    await act(async () => {
      popup.querySelector<HTMLElement>(".composer-tool-tray__queue-title")!.click()
    })
    expect(mount.querySelector(".composer-tool-tray__popup--queue")).not.toBeNull()
    expect(mount.querySelector(".composer-draft-queue")).toBeNull()
    expect(mount.querySelector(".composer-tool-tray__queue-header")?.getAttribute("aria-expanded")).toBe("false")
    await act(async () => {
      mount.querySelector<HTMLElement>(".composer-tool-tray__queue-close")!.click()
    })
    popup = mount.querySelector(".composer-tool-tray__popup--queue")!
    expect(popup.querySelector(".composer-draft-queue")).not.toBeNull()
    expect(calls).toEqual([])
    await act(async () => {
      popup.querySelector<HTMLButtonElement>(".composer-draft-queue__detail-action")!.click()
    })
    const dialog = window.document.querySelector(".composer-draft-detail__dialog")!
    expect(dialog.getAttribute("aria-label")).toBe("Edit queued message")
    const editor = dialog.querySelector<HTMLTextAreaElement>(".composer-draft-detail__editor")!
    expect(editor.value).toBe("Tin chờ 1")
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
      nativeSetter.call(editor, "Prompt sửa từ hộp thoại")
      editor.dispatchEvent(new window.Event("input", { bubbles: true }))
    })
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
    })
    expect(calls).toContain("edit:1:Prompt sửa từ hộp thoại")
    expect(window.document.querySelector(".composer-draft-detail__dialog")).toBeNull()
    await act(async () => {
      popup.querySelector<HTMLButtonElement>(".composer-draft-queue__send")!.click()
    })
    expect(calls).toContain("confirm:1")
    await act(async () => { setLocale("vi") })
    popup = mount.querySelector(".composer-tool-tray__popup--queue")!
    expect(popup.textContent).toContain("Chỉ gửi khi bạn xác nhận trong phiên Agent đang chạy")
    await act(async () => {
      popup.querySelector<HTMLButtonElement>(".composer-tool-tray__queue-header")!.click()
    })
    expect(mount.querySelector(".composer-tool-tray__popup--queue")).not.toBeNull()
    expect(mount.querySelector(".composer-draft-queue")).toBeNull()
    expect(mount.querySelectorAll(".composer-tool-pill__item")).toHaveLength(0)
  } finally {
    await act(async () => { root.unmount() })
    setLocale(initial)
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})

test("content-driven sections precede Composer without reserving the old four-pill height", () => {
  const composer = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.tsx", import.meta.url), "utf8")
  expect(composer.indexOf("<ComposerToolTray"))
    .toBeLessThan(composer.indexOf('className="chat-composer-main"'))
  expect(composer).not.toContain("<ComposerSessionStatus")
  expect(css).not.toContain(".composer-session-bar")
  expect(css).toMatch(/\.composer-tool-tray__bar\s*\{[^}]*height: auto;/)
  expect(css).toMatch(/\.composer-tool-tray__bar\s*\{[^}]*min-height: 0;/)
  expect(css).toMatch(/\.composer-tool-tray__section\s*\{[^}]*border-radius: 16px;/)
  expect(css).toMatch(/\.composer-tool-tray__section\.composer-tool-tray__popup--todo,\s*\.hh-chat-container \.composer-tool-tray__section\.composer-tool-tray__popup--queue\s*\{[^}]*border: 0;/)
  expect(css).toMatch(/\.composer-tool-tray__section \.composer-tool-tray__queue-header\s*\{[^}]*background: var\(--composer-session-surface\);/)
  expect(css).toMatch(/\.composer-tool-tray__section-body\s*\{[^}]*background: var\(--composer-session-surface\);/)
  expect(css).toMatch(/\.composer-tool-tray__popup--todo \.todo-write-popup\s*\{[^}]*background: var\(--composer-session-surface\);/)
  expect(css).toMatch(/\.composer-tool-tray__section \.composer-tool-tray__queue-count\s*\{[^}]*transform: scale\(\.88\);/)
})
