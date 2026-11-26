import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { translate } from "../../../package/chat-ui-react/src/i18n/locale.public.js"
import { createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { createErrorBanner } from "../../../package/chat-ui-react/src/presentation/error_banner/banner.public.js"
import { menuItems } from "../../../package/chat-ui-react/src/presentation/chat_container/menu_data.js"
import { initialSelection, selectOption, selectedItems, validateComposerItems } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { searchModels } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { ModelMenu } from "../../../package/chat-ui-react/src/presentation/menu_model/menu.public.js"
import { renderToStaticMarkup } from "react-dom/server"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { ConversationNavigation } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import { ConversationSplitLayout } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import type { ConversationNavigationItem } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import { isRequest } from "../../../package/desktop_protocol/src/protocol.public.js"
import { bindConversationId, createConversationNavigationState } from "../../../package/chat-ui-react/src/presentation/navigation/state.public.js"
import { createConversationActivityState } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { createElement } from "react"
import { ChatContainer } from "./support/composed_chat_container.js"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { ComposerAddPanel } from "../../../package/chat-ui-react/src/presentation/chat_container/composer_add_panel.js"
import type { ChatComposerAddItem, ChatComposerItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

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

test("desktop brand is beside the corrected navigation title, not in the titlebar", () => {
  const html = renderToStaticMarkup(createElement(ConversationNavigation, {
    items: [], state: createConversationNavigationState(), requestBuffer: { push() {} },
    brandLogoSrc: "./homegrowth_harness.svg",
  }))
  expect(html).toContain('class="left-panel__brand"')
  expect(html).toContain('class="left-panel__brand-logo" src="./homegrowth_harness.svg"')
  expect(html).toContain('<strong class="left-panel__title">Homegrowth Harness</strong>')
  expect(html.indexOf('class="left-panel__brand-logo"')).toBeLessThan(html.indexOf("Homegrowth Harness"))
  const runtime = readFileSync(resolve(import.meta.dir, "../../../workspace-frontend/src/ui/runtime.public.tsx"), "utf8")
  expect(runtime).toContain('brandLogoSrc: "./homegrowth_harness.svg"')
})

test("conversation ellipsis hover changes only its own color, not the row hover behavior", () => {
  const css = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/navigation/styles.css"), "utf8")
  expect(css).toMatch(/\.left-panel__conversation-row:hover:not\(:has\(\.left-panel__conversation-actions-button:hover\)\)\s*> \.left-panel__conversation:not\(\.is-active\) \{\s*background: var\(--left-panel-surface-hover\);/)
  expect(css).toMatch(/\.left-panel__conversation-row:is\(:hover, :focus-within\)[\s\S]*?\{\s*opacity: 1;\s*color: #dce3ea;\s*background: transparent;/)
  expect(css).toMatch(/\.left-panel__conversation-actions-button:is\(:hover, :focus-visible\) \{\s*color: #fff;\s*background: var\(--left-panel-surface-hover\);/)
  expect(css).not.toContain("#4a5563")
  const html = renderToStaticMarkup(createElement(ConversationNavigation, {
    items: [
      { kind: "conversation", id: "plain", title: "Standalone chat" },
      { kind: "repository", path: "D:/repo", name: "repo", conversations: [
        { kind: "conversation", id: "repo-chat", title: "Repository chat" },
      ] },
    ],
    state: createConversationNavigationState("plain"), requestBuffer: { push() {} },
  }))
  expect((html.match(/class="left-panel__conversation-row"/g) ?? [])).toHaveLength(2)
  expect((html.match(/class="left-panel__conversation-actions-button"/g) ?? [])).toHaveLength(2)
  expect(html).toMatch(/class="left-panel__conversation-row"><button[^>]*class="left-panel__conversation[^"]*"[^>]*>[\s\S]*?<\/button><span class="left-panel__conversation-actions">/)
})

test("conversation actions remain inside navigation beside native chat and delete without a confirmation dialog", () => {
  const source = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.tsx"), "utf8")
  const html = renderToStaticMarkup(createElement(ConversationNavigation, {
    items: [{ kind: "conversation", id: "deletable", title: "Deletable chat" }],
    state: createConversationNavigationState("deletable"), requestBuffer: { push() {} },
  }))
  expect(source).toContain('const above = rect.top - height - gap')
  expect(source).toContain('button.closest(".left-panel")?.getBoundingClientRect()')
  expect(source).toContain('const navRight = Math.min(window.innerWidth - margin,')
  expect(source).toContain('rect.right - width')
  expect(source).toContain('width: conversationActionsPosition.width')
  expect(source).toContain('above >= margin ? above : below')
  expect(source).toContain('await requestBuffer.push({ type: "delete_conversation", conversationId: conversation.id })')
  expect(source).toContain('onClick={() => { void deleteConversation(conversation) }}')
  expect(source).not.toContain('deleteDialog')
  expect(html).not.toContain('left-panel__delete-dialog')
})

test("copy conversation database path uses a selected ID, backend request and guarded clipboard", () => {
  expect(isRequest({ method: "get_conversation_database_path", conversationId: "convo-123" })).toBe(true)
  for (const id of ["", "../other", "a/b", " "]) {
    expect(isRequest({ method: "get_conversation_database_path", conversationId: id })).toBe(false)
  }
  expect(isRequest({ method: "get_conversation_database_path" })).toBe(false)
  const navigation = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.tsx"), "utf8")
  const runtime = readFileSync(resolve(import.meta.dir,
    "../../../workspace-frontend/src/ui/runtime.public.tsx"), "utf8")
  expect(navigation).toContain('t("nav.copyDatabasePath")')
  expect(navigation).toContain('if (typeof conversation.id !== "string" || !conversation.id.trim())')
  expect(navigation).toContain('await requestBuffer.push({ type: "copy_conversation_database_path", conversationId: conversation.id })')
  expect(runtime).toContain('method: "get_conversation_database_path", conversationId: id')
  expect(runtime).toContain('result.conversationId !== id')
  expect(runtime).toContain('await copyText(result.databasePath)')
})

test("only independently running conversations display the supplied animated BlocksWave icon", () => {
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
  const wave = html.slice(spinner, html.indexOf("</svg>", spinner))
  expect(wave).toContain('viewBox="0 0 24 24"')
  expect(wave).toContain('fill="currentColor"')
  expect((wave.match(/<rect\b/g) ?? [])).toHaveLength(9)
  expect((wave.match(/<animate\b/g) ?? [])).toHaveLength(36)
  expect(wave).toContain('values="7.33;1.33;7.33"')
  expect(wave).toContain("Đang hoạt động")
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
  const base = { selectionCore, renderBuffer, inputBuffer: { push() {} } }
  const navigation = {
    items: [{ kind: "conversation" as const, id: "chat-1", title: "Independent navigation" }],
    state: createConversationNavigationState("chat-1"), requestBuffer: { push() {} },
  }
  const withNavigation = renderToStaticMarkup(createElement(ConversationSplitLayout, { navigation },
    createElement(ChatContainer, { selectionCore, ...base, conversationId: "chat-1" })))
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
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: createChatRenderBuffer(), inputBuffer: { push() {} }, canSend: false,
  }))
  expect(html).toContain(`aria-label="${translate("composer.send")}"`)
  expect(html).toContain(`type="button" disabled="" aria-label="${translate("composer.send")}"`)
})

test("forgetting a deleted conversation clears its activity without affecting other conversations", () => {
  const state = createConversationActivityState()
  state.observe({ conversationId: "deleted", sendId: "send-one", status: "completed" })
  state.observe({ conversationId: "other", sendId: "send-two", status: "running" })
  const revision = state.revision()
  state.forget("deleted")
  expect(state.revision()).toBe(revision + 1)
  expect(state.isRunning("other")).toBe(true)
  state.observe({ conversationId: "deleted", sendId: "send-one", status: "running" })
  expect(state.isRunning("deleted")).toBe(true)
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

test("model selector keeps a pending catalog without inventing a model selection", () => {
  const usage = createChatContextUsageBuffer({ used: null, limit: 8000 })
  const items = menuItems({ models: [], activeModelId: "", contextUsageBuffer: usage })
  expect(items[0]?.kind).toBe("model")
  validateComposerItems(items)
  expect(selectedItems(items, initialSelection(items))).toEqual({})
  const pending = renderToStaticMarkup(createElement(ChatComposer, { selectionCore,
    composerItems: items, inputBuffer: { push() {} }, pinToBottom() {},
  }))
  expect(pending).toContain('class="chat-composer__model"')
  expect(pending).toContain('aria-label="Chọn mô hình, hiện tại Mô hình"')
  expect(pending).toContain('class="composer-popover model-menu model-dropup" hidden=""')
  expect(pending).toContain('aria-label="Đang chuẩn bị danh sách mô hình"')
  expect(pending.match(/class="model-dropup__skeleton-row"/g)).toHaveLength(5)
  expect(pending).toContain('aria-expanded="false"')

  const open = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels, models: [], isOpen: true, onSelect() {} }))
  expect(open).not.toContain('class="composer-popover model-menu model-dropup" hidden=""')
  expect(open).toContain('aria-label="Đang chuẩn bị danh sách mô hình"')
  const prepared = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels, isOpen: false,
    models: [{ model_id: "a", name: "Model A", provider: "A" }], onSelect() {} }))
  expect(prepared).toContain('class="composer-popover model-menu model-dropup" hidden=""')
  expect(prepared).not.toContain('data-model-id="a"')
  expect(prepared).toContain('model-dropup__skeleton-row')
  const empty = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels,
    models: [], loading: false, deferContent: false, onSelect() {},
  }))
  expect(empty).toContain('Chưa có mô hình')
  expect(empty).not.toContain('model-dropup__skeleton-row')
  expect(empty).not.toContain('Đang chuẩn bị')
  const reasoningPending = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels,
    models: [{ model_id: "a", name: "Model A", provider: "A" }], reasoningLoading: true, onSelect() {},
  }))
  expect(reasoningPending).toContain('data-model-id="a"')
  expect(reasoningPending).toContain('aria-label="Đang tải tùy chọn mô hình"')
  expect(reasoningPending).not.toContain('model-dropup__skeleton-row')
})

test("model panel opens choices above the dark reasoning path without reset or lightning", () => {
  const models = [
    { model_id: "gpt-six", name: "GPT-6.1 Sol", provider: "OpenAI" },
    { model_id: "other", name: "Other Model", provider: "Other" },
  ]
  const html = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels,
    models, selectedModelId: "gpt-six", onSelect() {},
    reasoning: {
      options: ["Low", "Medium", "High", "Max"].map((label) => ({ label })),
      selectedIndex: 3, onChange() {},
    },
  }))
  expect(html).toContain('data-model-list-open="true"')
  expect(html).toContain('data-has-reasoning="true"')
  expect(html).toContain("GPT-6.1 Sol")
  expect(html).toContain('class="model-dropup__effort"')
  expect(html).toContain(">Max</span>")
  expect(html).not.toContain('model-dropup__reset')
  expect(html).toContain('class="model-dropup__reasoning-path"')
  expect(html).toContain('role="group" aria-label="Mức suy luận" data-current-label="Max"')
  expect(html).toContain('data-current-label="Max" data-at-end="true"')
  expect(html.match(/class="model-dropup__reasoning-node"/g)).toHaveLength(4)
  expect(html.match(/class="model-dropup__reasoning-link"/g)).toHaveLength(3)
  expect(html.match(/d="M 0 21 H 100"/g)).toHaveLength(3)
  expect(html).not.toContain('model-dropup__reasoning-flow')
  expect(html).not.toContain('class="model-dropup__reasoning-orbit"')
  expect(html.match(/class="model-dropup__moon model-dropup__moon--/g)).toHaveLength(5)
  expect(html).toContain('class="model-dropup__moons" aria-hidden="true"')
  expect(html).not.toContain('C 24 21 30 29')
  expect(html.match(/data-filled="true"/g)).toHaveLength(4)
  expect(html).toContain('class="model-dropup__reasoning-illumination" style="width:100%"')
  expect(html).toContain('class="model-dropup__reasoning-chaser"')
  expect(html).toContain('aria-label="Mức suy luận: Max" aria-pressed="true"')
  expect(html).not.toContain('type="range"')
  expect(html).toContain('role="listbox" aria-label="Danh sách mô hình" aria-busy="false"')
  expect(html).not.toContain("lightning")
  expect(html).not.toContain("zap")

  const middle = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels,
    models, selectedModelId: "gpt-six", onSelect() {},
    reasoning: { options: ["Low", "Medium", "High"].map(label => ({ label })),
      selectedIndex: 1, onChange() {} },
  }))
  expect(middle.match(/class="model-dropup__reasoning-node"/g)).toHaveLength(3)
  expect(middle.match(/class="model-dropup__reasoning-link"/g)).toHaveLength(2)
  expect(middle.match(/d="M 0 21 H 100"/g)).toHaveLength(2)
  expect(middle).not.toContain('model-dropup__reasoning-flow')
  expect(middle.match(/data-filled="true"/g)).toHaveLength(2)
  expect(middle.match(/data-filled="false"/g)).toHaveLength(1)
  expect(middle).toContain('class="model-dropup__reasoning-illumination" style="width:50%"')
  expect(middle).toContain('data-current-label="Medium" data-at-end="false"')
  expect(middle).toContain('aria-label="Mức suy luận: Medium" aria-pressed="true"')

  const lastWithoutMax = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels,
    models, selectedModelId: "gpt-six", onSelect() {},
    reasoning: { options: [{ label: "Low" }, { label: "High" }], selectedIndex: 1, onChange() {} },
  }))
  expect(lastWithoutMax).toContain('data-current-label="High" data-at-end="true"')
  expect(lastWithoutMax).not.toContain('model-dropup__reasoning-flow')
  expect(lastWithoutMax.match(/class="model-dropup__moon model-dropup__moon--/g)).toHaveLength(5)

  const single = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels,
    models, selectedModelId: "gpt-six", onSelect() {},
    reasoning: { options: [{ label: "High" }], selectedIndex: 0, onChange() {} },
  }))
  expect(single.match(/class="model-dropup__reasoning-node"/g)).toHaveLength(1)
  expect(single).not.toContain('class="model-dropup__reasoning-link"')
  expect(single).not.toContain('class="model-dropup__reasoning-flow"')
  expect(single).toContain('class="model-dropup__reasoning-illumination" style="width:0%"')
  expect(single).toContain('data-current-label="High" data-at-end="false"')

  const withoutReasoning = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels,
    models, selectedModelId: "other", onSelect() {},
  }))
  expect(withoutReasoning).toContain('data-model-list-open="true"')
  expect(withoutReasoning).toContain('data-has-reasoning="false"')
  expect(withoutReasoning).toContain('role="listbox"')
  expect(withoutReasoning).not.toContain('model-dropup__reasoning-path')
  expect(withoutReasoning).not.toContain('class="model-dropup__effort"')
  expect(withoutReasoning.indexOf('class="model-dropup__options"'))
    .toBeLessThan(withoutReasoning.indexOf('class="model-dropup__controls"'))
  const waiting = renderToStaticMarkup(createElement(ModelMenu, { searchModels: selectionCore.searchModels, models: [], onSelect() {} }))
  expect(waiting).toContain('data-model-list-open="true"')
  expect(waiting).toContain('data-models-pending="true"')
  expect(waiting).toContain('aria-busy="true"')
  expect(waiting).toContain('aria-label="Đang chuẩn bị danh sách mô hình"')
  expect(waiting.match(/class="model-dropup__skeleton-row"/g)).toHaveLength(5)
  expect(waiting).not.toContain('Không tìm thấy mô hình')
  expect(waiting).not.toContain('class="model-dropup__option model-menu__choice')
  const composer = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.tsx"), "utf8")
  const css = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/composer.css"), "utf8")
  const panelStyles = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/menu_model/styles.css"), "utf8")
  expect(composer.indexOf('<div className="chat-composer__model-cluster">'))
    .toBeLessThan(composer.indexOf('{modelItem?.kind === "model" && <ModelMenu'))
  expect(composer).toContain('isOpen={picker === modelIndex}')
  expect(css).toContain(".hh-chat-container .chat-composer__model-cluster {\n  position: relative;")
  expect(css).toContain("bottom: calc(100% + 6px)")
  expect(panelStyles).toContain('.model-dropup[data-has-reasoning="false"] .model-dropup__controls')
  expect(panelStyles).toContain('height: min(360px, calc(100vh - 180px))')
  expect(panelStyles).toMatch(/\.model-dropup\[data-model-list-open="false"\]\s*\{[^}]*height:\s*auto;/)
  expect(panelStyles).toContain('.model-dropup[hidden] { display: none; }')
  expect(panelStyles).toContain('flex: 1 1 auto;')
  expect(panelStyles).toContain('overflow-y: auto;')
  expect(panelStyles).toContain('.model-dropup__skeleton-row')
  expect(panelStyles).toContain('animation: model-dropup-skeleton-sweep 3s linear infinite')
  expect(panelStyles).toContain('@keyframes model-dropup-skeleton-sweep')
  expect(panelStyles).toContain('76%, 100% { background-position: calc(100% + var(--model-skeleton-band)) 0, 0 0; }')
  expect(panelStyles).toContain('transition: width 580ms')
  expect(panelStyles).toContain('.model-dropup__reasoning-chaser')
  expect(panelStyles).toMatch(/\.model-dropup__reasoning-link \{[^}]*z-index: 1;/)
  expect(panelStyles).toMatch(/\.model-dropup__reasoning-illumination \{[^}]*z-index: 2;/)
  expect(panelStyles).toContain('background: linear-gradient(90deg, #42464c, #5e6771 72%, #87929e)')
  expect(panelStyles).toContain('height: 3px;\n  transform: translateY(-50%)')
  expect(panelStyles).not.toContain('.model-dropup__reasoning-flow')
  expect(panelStyles).not.toContain('@keyframes reasoning-orbit-flow')
  expect(panelStyles).not.toContain('.model-dropup__reasoning-orbit')
  expect(panelStyles).toContain('@keyframes reasoning-moon-wander-a')
  expect(panelStyles).toContain('@keyframes reasoning-moon-wander-b')
  expect(panelStyles).toContain('@keyframes reasoning-moon-wander-c')
  expect(panelStyles).not.toContain('@keyframes reasoning-energy-flow')
  expect(panelStyles).toContain('.model-dropup__reasoning-path[data-at-end="true"] .model-dropup__moon--5')
  expect(panelStyles).toContain('transition-delay: var(--reasoning-chase-delay, 0ms)')
  expect(panelStyles).toContain('@media (prefers-reduced-motion: reduce)')
  expect(panelStyles).toContain('animation: none;\n    opacity: 0;')
  expect(panelStyles).not.toContain("min-height: 42px")
})
test("permission button and + launcher exist only when caller defines their items", () => {
  const props = { selectionCore, composerItems: [] as readonly ChatComposerItem[], inputBuffer: { push: () => {} }, pinToBottom: () => {} }
  const empty = renderToStaticMarkup(createElement(ChatComposer, props))
  expect(empty).toContain('aria-label="Chọn mô hình, hiện tại Mô hình"')
  expect(empty).toContain('class="chat-composer__model"')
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
  const html = renderToStaticMarkup(createElement(ChatComposer, { selectionCore,
    ...props, composerItems: [permission],
    addPanelItems: [{ id: "file", label: "My files", description: "From device", icon: "file" }],
    onAddPanelSelect: () => {},
  }))
  expect(html).toContain("Review every action")
  expect(html).toContain(translate("composer.add"))
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain("full_access")
  expect(html).not.toContain("approval_required")
  expect(() => renderToStaticMarkup(createElement(ChatComposer, { selectionCore,
    ...props, addPanelItems: [{ id: "orphan", label: "No handler", icon: "file" }],
  }))).toThrow("Add panel items require onAddPanelSelect")
  expect(() => validateComposerItems([permission, { ...permission, id: "another" }]))
    .not.toThrow()
  expect(() => validateComposerItems([permission, { ...permission, id: "another" },
    { ...permission, id: "third" }])).not.toThrow()
  expect(() => renderToStaticMarkup(createElement(ChatComposer, { ...props, selectionCore,
    composerItems: [permission, { ...permission, id: "another" },
    { ...permission, id: "third" }, { ...permission, id: "fourth" }] })))
    .toThrow("Only three permission composer items")
})

test("permission popover provides its own button styles without requiring an .hh-ui parent", () => {
  const css = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/composer.css"), "utf8")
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
    { id: "upload", icon: "image", label: "Thêm ảnh", description: "Tải lên từ máy tính" },
    { id: "web", icon: "globe", label: "Tìm kiếm trên mạng", description: "Tìm thông tin theo thời gian thực" },
    { id: "disabled", icon: "book-open", label: "Unavailable", disabled: true },
  ]
  const html = renderToStaticMarkup(createElement(ComposerAddPanel, {
    items, onSelect: () => {},
  }))
  expect(html).toContain('role="menu"')
  expect(html.match(/role="menuitem"/g)).toHaveLength(3)
  expect(html).toContain("Thêm ảnh")
  expect(html).toContain("Tải lên từ máy tính")
  expect(html).toContain('m21 15-5-5L5 21')
  expect(html).toContain("Tìm kiếm trên mạng")
  expect(html).toContain("Unavailable")
  expect(html).toContain("disabled")
  expect(html).not.toContain("Tích hợp")
  const source = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/composer_add_panel.css"), "utf8")
  expect(source).toContain("left: var(--chat-x-padding)")
  // Match the composer's actual left/right gutters, including split layouts.
  expect(source).toContain("width: auto")
  expect(source).toContain("right: var(--chat-x-padding)")
  expect(source).not.toContain("425px")
  expect(source).toContain("overflow-y: auto")
})

test("+ button is transparent at rest and its circular background is hover-only", () => {
  const css = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/composer.css"), "utf8")
  const normal = css.match(/\.hh-chat-container \.chat-composer__add \{([^}]*)\}/)?.[1]
  const hover = css.match(/\.hh-chat-container \.chat-composer__add:hover \{([^}]*)\}/)?.[1]
  expect(normal).toContain("border-radius: 50%")
  expect(normal).toContain("background: transparent")
  expect(hover).toContain("background: #414141")
  expect(css).not.toContain('.chat-composer__add[aria-expanded="true"]')
})

test("+ panel opens native image picker or caller action, closing the menu on selection", () => {
  const source = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.tsx"), "utf8")
  expect(source).toContain('className="composer-area" ref={composerAreaRef}')
  expect(source).toContain('if (!composerAreaRef.current?.contains(event.target)) setAddOpen(false)')
  expect(source).toMatch(/onClick=\{\(\) => \{\s*if \(!addOpen\) onAddPanelOpen\?\.\(\)\s*setAddOpen\(value => !value\)/)
  expect(source).not.toContain('onClick={() => { setPicker(null); setAddOpen((value) => !value) }}')
  expect(source).toContain('onSelect={(id) => {')
  expect(source).toContain('if (id === "__attach_image") imagePicker.current?.click()')
  expect(source).toContain('else onAddPanelSelect?.(id)')
  expect((source.match(/setAddOpen\(false\)/g) ?? []).length).toBeGreaterThanOrEqual(2)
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
test("error banner exposes the newest notice and dismisses the stack", () => {
  const banner = createErrorBanner()
  banner.show("one", "raw one", "error")
  banner.show("two", "raw two", "warning")
  expect(banner.current()?.summary).toBe("two")
  banner.dismiss()
  expect(banner.current()).toBeNull()
  banner.dispose()
})

test("error notices stay visible until dismissed; nonerrors retain expiry", () => {
  const source = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/error_banner/banner.public.tsx"), "utf8")
  expect(source).toContain('if (status !== "error")')
  const banner = createErrorBanner()
  banner.show("Send không có phản hồi", "{ \"type\": \"empty_response\" }", "error")
  expect(banner.current()?.summary).toBe("Send không có phản hồi")
  banner.dismiss()
  expect(banner.current()).toBeNull()
  banner.dispose()
})

test("error banner keeps only the five newest notices and dismisses one notice by ID", () => {
  const banner = createErrorBanner()
  for (let index = 1; index <= 6; index++) banner.show(`notice ${index}`, `raw ${index}`, "error")
  expect(banner.all().map(notice => notice.summary)).toEqual([
    "notice 2", "notice 3", "notice 4", "notice 5", "notice 6",
  ])
  const oldestVisible = banner.all()[0]!
  banner.dismiss(oldestVisible.id)
  expect(banner.all().map(notice => notice.summary)).toEqual([
    "notice 3", "notice 4", "notice 5", "notice 6",
  ])
  banner.dispose()
})
