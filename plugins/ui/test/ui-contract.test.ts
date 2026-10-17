import { expect, test } from "bun:test"
import { createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer } from "../src/chat_container/buffers.js"
import { createErrorBanner } from "../src/error_banner/banner.public.js"
import { menuItems } from "../src/chat_container/menu_data.js"
import { initialSelection, selectOption, selectedItems, validateComposerItems } from "../src/chat_container/composer_state.js"
import { searchModels } from "../src/menu_model/search.js"
import { renderToStaticMarkup } from "react-dom/server"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { ConversationNavigation } from "../src/navigation/navigation.public.js"
import { ConversationSplitLayout } from "../src/navigation/split_layout.public.js"
import type { ConversationNavigationItem } from "../src/navigation/navigation.public.js"
import { bindConversationId, createConversationNavigationState } from "../src/navigation/state.public.js"
import { createElement } from "react"
import { ChatContainer } from "../src/chat_container/container.public.js"
import { ChatComposer } from "../src/chat_container/composer.public.js"
import { ComposerAddPanel } from "../src/chat_container/composer_add_panel.js"
import type { ChatComposerAddItem, ChatComposerItem } from "../src/chat_container/types.js"

test("conversation navigation has no Library, Settings or repository Explorer action", () => {
  const html = renderToStaticMarkup(createElement(ConversationNavigation, {
    items: [{ kind: "repository", path: "D:/work", name: "work", conversations: [
      { kind: "conversation", id: "a", title: "Conversation A" },
    ] }],
    state: createConversationNavigationState("a", "D:/work"), requestBuffer: { push() {} },
  }))
  expect(html).toContain("work")
  expect(html).toContain('title="Tạo đoạn chat mới"')
  expect(html).toContain("iicon-left-panel-project-folder")
  for (const removed of ["Thư viện", "Cài đặt", "left-panel__footer",
    "left-panel__project-explorer", 'title="Explorer"']) {
    expect(html).not.toContain(removed)
  }
  const demo = readFileSync(resolve(import.meta.dir, "../demo/main.tsx"), "utf8")
  expect(demo).not.toContain('title="Explorer"')
  expect(demo).not.toContain('title="Terminal"')
  expect(demo).not.toContain('title="Đóng/mở bảng bên phải"')
  expect(demo).not.toContain('className="md-demo-header-actions"')
  expect(demo).not.toContain('className="md-demo-right"')
})

test("only independently running conversations display a sidebar spinner", () => {
  const html = renderToStaticMarkup(createElement(ConversationNavigation, {
    items: [{ kind: "repository", path: "D:/work", name: "work", conversations: [
      { kind: "conversation", id: "active", title: "Active chat" },
      { kind: "conversation", id: "background", title: "Background chat", running: true },
    ] }],
    state: createConversationNavigationState("active", "D:/work"), requestBuffer: { push() {} },
  }))
  const background = html.indexOf("Background chat")
  const active = html.indexOf("Active chat")
  const spinner = html.indexOf('class="left-panel__activity-spinner"')
  expect(background).toBeGreaterThan(0)
  expect(spinner).toBeGreaterThan(background)
  expect(active).toBeGreaterThan(0)
  expect(html.slice(active, background)).not.toContain("left-panel__activity-spinner")
  expect((html.match(/class="left-panel__activity-spinner"/g) ?? [])).toHaveLength(1)
})

test("navigation renders caller-defined item order and content without inferring repository membership", () => {
  const items: ConversationNavigationItem[] = [
    { kind: "repository", path: "D:/repo", name: "Repo", conversations: [
      { kind: "conversation", id: "last", title: "Second from caller" },
      { kind: "conversation", id: "first", title: "First from caller" },
    ] },
    { kind: "conversation", id: "standalone", title: "Outside repo", createdAtLabel: "Hôm nay" },
  ]
  const props = { items, state: createConversationNavigationState("first", "D:/repo"), requestBuffer: { push() {} } }
  const html = renderToStaticMarkup(createElement(ConversationNavigation, props))
  expect(html.indexOf("Second from caller")).toBeLessThan(html.indexOf("First from caller"))
  expect(html).toContain("Outside repo")
  const changed = renderToStaticMarkup(createElement(ConversationNavigation, {
    ...props, items: [{ kind: "conversation" as const, id: "replacement", title: "Immediate replacement" }],
  }))
  expect(changed).toContain("Immediate replacement")
  expect(changed).not.toContain("Second from caller")
  expect(changed).not.toContain("Outside repo")
})

test("split layout composes navigation, actual separator and independent ChatContainer siblings", () => {
  const renderBuffer = createChatRenderBuffer()
  const base = { renderBuffer, inputBuffer: { push() {} } }
  const navigation = {
    items: [{ kind: "conversation" as const, id: "chat-1", title: "Independent navigation" }],
    state: createConversationNavigationState("chat-1"), requestBuffer: { push() {} },
  }
  const withNavigation = renderToStaticMarkup(createElement(ConversationSplitLayout, { navigation },
    createElement(ChatContainer, { ...base, conversationId: "chat-1" })))
  expect(withNavigation).toContain("Independent navigation")
  expect(withNavigation).toContain("hh-chat-layout")
  expect(withNavigation).toContain('role="separator"')
  expect(withNavigation).toContain("hh-chat-pane")
  expect(withNavigation).toContain("hh-chat-container")
  expect(withNavigation.indexOf("left-panel-host")).toBeLessThan(withNavigation.indexOf('role="separator"'))
  expect(withNavigation.indexOf('role="separator"')).toBeLessThan(withNavigation.indexOf("hh-chat-container"))
  const without = renderToStaticMarkup(createElement(ChatContainer, base))
  expect(without).not.toContain("Independent navigation")
  expect(without).not.toContain("hh-chat-layout")
})

test("UI selection owns the current ID and Send uses the live ID, not a stale render", () => {
  const state = createConversationNavigationState("a", "D:/repo")
  const snapshots: string[] = []
  const unsubscribe = state.subscribe(() => snapshots.push(state.snapshot().conversationId ?? "none"))
  const input = { type: "send" as const, id: "input-1", text: "hello", items: { model_id: "gpt-6" } }
  expect(bindConversationId(input, state)).toEqual({ ...input, conversationId: "a" })
  state.open("b", "D:/repo")
  expect(bindConversationId(input, state)).toEqual({ ...input, conversationId: "b" })
  state.open("b", "D:/repo")
  expect(snapshots).toEqual(["b"])
  state.open(null, null)
  expect(() => bindConversationId(input, state)).toThrow("Select or create a conversation")
  unsubscribe()
  expect(snapshots).toEqual(["b", "none"])
  expect(input).not.toHaveProperty("conversationId")
})

test("empty repo emits one create request, including across remounts, then clears on materialization", () => {
  const state = createConversationNavigationState()
  const requests: string[] = []
  const emit = (path: string) => requests.push(path)
  const empty = [{ path: "D:/first", hasConversations: false }]
  state.requestMissingConversations(empty, emit)
  state.requestMissingConversations(empty, emit)
  state.requestMissingConversations([...empty, { path: "D:/second", hasConversations: false }], emit)
  expect(requests).toEqual(["D:/first", "D:/second"])
  state.requestMissingConversations([{ path: "D:/first", hasConversations: true }], emit)
  state.requestMissingConversations(empty, emit)
  expect(requests).toEqual(["D:/first", "D:/second", "D:/first"])
  state.clearPendingCreation("D:/first")
  state.requestMissingConversations(empty, emit)
  expect(requests).toHaveLength(4)
  state.clearPendingCreation("D:/first")
  expect(() => state.requestMissingConversations(empty, () => { throw Error("Backend rejected") })).toThrow()
  state.requestMissingConversations(empty, emit)
  expect(requests).toHaveLength(5)
})

test("composer has no Send while navigation has no current conversation", () => {
  const html = renderToStaticMarkup(createElement(ChatContainer, {
    renderBuffer: createChatRenderBuffer(), inputBuffer: { push() {} }, canSend: false,
  }))
  expect(html).toContain('aria-label="Send message"')
  expect(html).toContain('type="button" disabled="" aria-label="Send message"')
})

test("render buffer reproduces TUI append/prepend/update/batch and transient banner semantics", () => {
  const buffer = createChatRenderBuffer()
  const changes: string[] = []
  const off = buffer.subscribe((value) => changes.push(value.type))
  buffer.append([{ id: "a", type: "user", content: "first" }])
  buffer.prepend([{ id: "b", type: "reply", content: "older" }], { requestId: 1, hasMore: false })
  expect(buffer.update("a", { id: "a", type: "reply", content: "updated" })).toBe(true)
  buffer.batch([{ type: "trim_start", count: 1 }, { type: "append", items: [{ id: "c", type: "reply", content: "newer" }] }], "newer", { requestId: 2, hasMore: false })
  buffer.push({ type: "error_banner", summary: "warning", raw: "raw", status: "warning" })
  expect(buffer.snapshot().map((item) => item.id)).toEqual(["a", "c"])
  expect(changes).toEqual(["append", "prepend", "update", "batch", "error_banner"])
  buffer.clear()
  expect(buffer.snapshot()).toEqual([])
  off()
})
test("model choices do not implicitly render permissions; caller defines the permission item", () => {
  const usage = createChatContextUsageBuffer({ used: null, limit: 200000 })
  const menu = menuItems({
    models: [
      { model_id: "a", name: "Alpha", provider: "A", reasoning_efforts: ["low", "high"], reasoning_effort: "high" },
      { model_id: "b", name: "Beta", provider: "B", reasoning_efforts: ["minimal", "medium"], reasoning_effort: "medium" },
    ],
    activeModelId: "a", contextUsageBuffer: usage,
  })
  expect(menu.some((item) => item.kind !== "context_window" && item.id === "access")).toBe(false)
  const items = [...menu, { kind: "select", id: "access", label: "Permission", placement: "permission",
    selectedIndex: 1, options: [
      { label: "Readonly", value: "read_only" }, { label: "Full", value: "full_access" },
    ] }] as const
  const initial = initialSelection(items)
  expect(selectedItems(items, initial)).toEqual({ model_id: "a", reasoning_effort: "high", access: "full_access" })
  expect(selectedItems(items, selectOption(items, initial, 0, 1))).toEqual({ model_id: "b", reasoning_effort: "medium", access: "full_access" })
  expect(searchModels(menu[0].kind === "model" ? menu[0].models : [], "bet")).toHaveLength(1)
})
test("permission button and + launcher exist only when caller defines their items", () => {
  const props = { composerItems: [] as readonly ChatComposerItem[], inputBuffer: { push: () => {} }, pinToBottom: () => {} }
  const empty = renderToStaticMarkup(createElement(ChatComposer, props))
  expect(empty).not.toContain("chat-composer__sandbox")
  expect(empty).not.toContain("chat-composer__add")
  expect(empty).not.toContain("composer-add-panel")

  const permission: ChatComposerItem = {
    kind: "select", placement: "permission", id: "sandbox_policy", label: "Permission",
    options: [
      { label: "Review every action", value: "manual" },
      { label: "Trusted workspace", value: "trusted" },
    ],
  }
  const html = renderToStaticMarkup(createElement(ChatComposer, {
    ...props, composerItems: [permission],
    addPanelItems: [{ id: "file", label: "My files", description: "From device", icon: "file" }],
    onAddPanelSelect: () => {},
  }))
  expect(html).toContain("Review every action")
  expect(html).toContain("Add to conversation")
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain("full_access")
  expect(html).not.toContain("approval_required")
  expect(() => renderToStaticMarkup(createElement(ChatComposer, {
    ...props, addPanelItems: [{ id: "orphan", label: "No handler", icon: "file" }],
  }))).toThrow("Add panel items require onAddPanelSelect")
  expect(() => validateComposerItems([permission, { ...permission, id: "another" }]))
    .toThrow("Only one permission composer item")
})

test("permission popover provides its own button styles without requiring an .hh-ui parent", () => {
  const css = readFileSync(resolve(import.meta.dir, "../src/chat_container/composer.css"), "utf8")
  const reset = css.match(/\.hh-chat-container \.composer-popover:where\(:not\(\.model-dropup\)\) button \{([^}]*)\}/)?.[1]
  expect(reset).toContain("border: 0")
  expect(reset).toContain("background: transparent")
  expect(reset).toContain("color: inherit")
  expect(reset).toContain("font: inherit")
  expect(css).toContain(".hh-chat-container .popover-options button.active")
  expect(css).toContain(".hh-chat-container .popover-options button:focus-visible")
})

test("+ panel renders only caller-supplied icon, title and description rows", () => {
  const items: readonly ChatComposerAddItem[] = [
    { id: "upload", icon: "file", label: "Thêm ảnh & tệp", description: "Tải lên từ máy tính" },
    { id: "web", icon: "globe", label: "Tìm kiếm trên mạng", description: "Tìm thông tin theo thời gian thực" },
    { id: "disabled", icon: "book-open", label: "Unavailable", disabled: true },
  ]
  const html = renderToStaticMarkup(createElement(ComposerAddPanel, {
    items, onSelect: () => {},
  }))
  expect(html).toContain('role="menu"')
  expect(html.match(/role="menuitem"/g)).toHaveLength(3)
  expect(html).toContain("Thêm ảnh &amp; tệp")
  expect(html).toContain("Tải lên từ máy tính")
  expect(html).toContain("Tìm kiếm trên mạng")
  expect(html).toContain("Unavailable")
  expect(html).toContain("disabled")
  expect(html).not.toContain("Tích hợp")
  const source = readFileSync(resolve(import.meta.dir, "../src/chat_container/composer_add_panel.css"), "utf8")
  expect(source).toContain("left: var(--chat-x-padding)")
  expect(source).toContain("right: var(--chat-x-padding)")
  expect(source).toContain("overflow-y: auto")
})

test("+ button is transparent at rest and its circular background is hover-only", () => {
  const css = readFileSync(resolve(import.meta.dir, "../src/chat_container/composer.css"), "utf8")
  const normal = css.match(/\.hh-chat-container \.chat-composer__add \{([^}]*)\}/)?.[1]
  const hover = css.match(/\.hh-chat-container \.chat-composer__add:hover \{([^}]*)\}/)?.[1]
  expect(normal).toContain("border-radius: 50%")
  expect(normal).toContain("background: transparent")
  expect(hover).toContain("background: #414141")
  expect(css).not.toContain('.chat-composer__add[aria-expanded="true"]')
})

test("+ panel closes only on outside-composer pointer or toggling +", () => {
  const source = readFileSync(resolve(import.meta.dir, "../src/chat_container/composer.public.tsx"), "utf8")
  expect(source).toContain('className="composer-area" ref={composerAreaRef}')
  expect(source).toContain('if (!composerAreaRef.current?.contains(event.target)) setAddOpen(false)')
  expect(source).toContain('onClick={() => { setPicker(null); setAddOpen((value) => !value) }}')
  expect(source).toContain('onSelect={(id) => onAddPanelSelect?.(id)}')
  expect(source.match(/setAddOpen\(false\)/g)).toHaveLength(1)
  expect(source).not.toContain('addPanelAreaRef')
  expect(source).not.toContain('addButtonRef')
  expect(source).not.toContain('if (event.key === "Escape") { setPicker(null); setAddOpen(false) }')
})

test("observable activity and context updates have unsubscribe semantics", () => {
  const activity = createChatActivityBuffer()
  const seen: string[] = []
  const stop = activity.subscribe((value) => seen.push(value))
  activity.set("Thinking"); activity.set("Thinking"); stop(); activity.set("Reply")
  expect(seen).toEqual(["Thinking"])
  const context = createChatContextUsageBuffer({ used: 2, limit: 100 })
  let count = 0
  context.subscribe(() => { count++ })
  context.set({ used: 2, limit: 100 })
  context.set({ used: 3, limit: 100 })
  expect(count).toBe(1)
})
test("error banner exposes single dismissible notice", () => {
  const banner = createErrorBanner()
  banner.show("one", "raw one", "error")
  banner.show("two", "raw two", "warning")
  expect(banner.current()?.summary).toBe("two")
  banner.dismiss()
  expect(banner.current()).toBeNull()
  banner.dispose()
})
