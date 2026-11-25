import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { runInNewContext } from "node:vm"
import { resolve } from "node:path"
import { readFile } from "node:fs/promises"
import type { VendorConversationAPI } from "../../../package/desktop_protocol/src/protocol.contract.js"

const root = resolve(import.meta.dir, "../../..")
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
/** Unit isolation for the vendor owner state machine. The real Astryx
 * React island is separately compiled and tested in Electron; this mock
 * keeps the extension's session API independent from React scheduling. */
function mockAstryxTabs(win: Window) {
  return {
    mount(target: HTMLElement, options: {
      value: string; label: string; chats: readonly { id: string; title: string }[];
      onChange(value: string): void
    }) {
      const root = win.document.createElement("div")
      root.className = "astryx-tab-list"
      root.setAttribute("role", "tablist")
      root.setAttribute("aria-label", options.label)
      let active = options.value
      let chats = [...options.chats]
      let entries: [string, string][] = []
      const refresh = () => {
        entries = [
          ...chats.map(chat => [`chat:${chat.id}`, chat.title] as [string, string]),
          ["accounts", "Quản lý tài khoản"], ["navigation", "Điều hướng hội thoại"],
        ]
        root.replaceChildren()
        for (const [value, label] of entries) {
          const button = win.document.createElement("button")
          button.type = "button"; button.setAttribute("role", "tab")
          button.dataset.tabValue = value
          button.textContent = label
          const selected = value === active
          button.setAttribute("aria-selected", String(selected))
          button.tabIndex = selected ? 0 : -1
          button.addEventListener("click", () => {
            options.onChange(value); active = value; refresh()
          })
          root.append(button)
        }
      }
      root.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
        event.preventDefault()
        const index = entries.findIndex(([id]) => id === active)
        const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + entries.length) % entries.length
        root.querySelector<HTMLButtonElement>(`[data-tab-value="${entries[next]![0]}"]`)!.click()
      })
      refresh()
      target.append(root)
      return {
        setValue(value: string) { active = value; refresh() },
        setState(value: string, updated: readonly { id: string; title: string }[]) {
          active = value; chats = [...updated]; refresh()
        },
        setAccountIndicator(indicator?: {status: "loading" | "connected"}) {
          root.dataset.accountIndicator = indicator?.status ?? "none"
        },
        dispose() { root.remove() },
      }
    },
  }
}
for (const [directory, extensionId, prefix] of [["codex_gateway", "codex-gateway", "cw"], ["antigravity", "antigravity", "ag"]]) {
  for (const mode of ["requested", "existing", "new"]) {
  test(`${extensionId}: ${mode} removes chat tabs when their conversation or repository is deleted`, async () => {
    const built = await Bun.build({ entrypoints: [resolve(root, `plugins/${directory}/src/ui/embedded.public.ts`)], target: "browser", format: "iife" })
    expect(built.success).toBe(true)
    const source = await built.outputs[0]!.text(), win = new Window()
    Object.defineProperty(win.HTMLDialogElement.prototype, "showModal", { value() { throw Error("Account popup must not enter the Host top layer") } })
    const outlet = win.document.createElement("div"); outlet.id = "vendor-outlet"; win.document.body.append(outlet)
    let contribution: { mount(context: unknown): () => void } | undefined
    let repositoryListener: ((value: { conversationId: string; repositoryPath: string }) => void) | undefined
    const opened: string[] = [], closed: string[] = [], requests: string[] = [], presentations: string[] = []
    const conversationListeners = new Set<Parameters<VendorConversationAPI["subscribeConversations"]>[0]>()
    const publishConversations = (items: Parameters<Parameters<VendorConversationAPI["subscribeConversations"]>[0]>[0]) => {
      for (const listener of conversationListeners) listener(items)
    }
    const repositoryListeners = new Set<Parameters<VendorConversationAPI["subscribeRepositories"]>[0]>()
    const publishRepositories = (items: Parameters<Parameters<VendorConversationAPI["subscribeRepositories"]>[0]>[0]) => {
      for (const listener of repositoryListeners) listener(items)
    }
    const api: VendorConversationAPI = {
      ui: { mount() { return { update() {}, dispose() {} } } },
      initialConversationId: mode === "requested" ? "requested-existing" : undefined,
      async create(input) {
        expect(mode).toBe("new"); expect(input.repositoryPath).toBe(root)
        // The backend publishes the authoritative catalog before acknowledging
        // the created owner. The UI must not open an optimistic unconfirmed ID.
        publishConversations([{ id: "vendor-new", repositoryPath: root, title: "Cuộc trò chuyện mới",
          chat_vendor: { extension_id: extensionId! } }])
        return { conversationId: "vendor-new" }
      },
      async list() { return [] },
      async query() { throw Error("Navigation must use the conversation buffer") },
      subscribeConversations(listener) {
        conversationListeners.add(listener)
        listener(mode === "existing" ? [{ id: "vendor-existing", repositoryPath: root, title: "Existing",
          chat_vendor: { extension_id: extensionId! } }] : [])
        return () => { conversationListeners.delete(listener) }
      },
      subscribeRepositories(listener) {
        repositoryListeners.add(listener)
        listener([{ path: root, name: "homegrowh_harness" }])
        return () => { repositoryListeners.delete(listener) }
      },
      async repositories() { return [{ path: root, name: "homegrowh_harness" }] },
      async getTitle(input) { return input.conversationId },
      subscribeTitles() { return () => {} },
      setPresentation(next) { presentations.push(next) },
      async open(input) { expect(input.target).toBe("extension_panel"); opened.push(input.conversationId) },
      async close(input) { closed.push(input.conversationId) },
    }
    const timers = new Map<number, unknown>(); let nextTimer = 0
    runInNewContext(source, {
      window: { hhVendorAstryxTabList: mockAstryxTabs(win), hostViewRegistry: {
        register(value: typeof contribution) { contribution = value },
        registerBuffer(id: string, listener: typeof repositoryListener) {
          expect(id).toBe(extensionId); repositoryListener = listener
          listener!({ conversationId: "ordinary", repositoryPath: root })
          return () => { repositoryListener = undefined }
        },
        openExternalUrl() { throw Error("No login was requested") },
      }, matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) },
      document: win.document, Element: win.Element, HTMLElement: win.HTMLElement,
      NodeFilter: win.NodeFilter, MutationObserver: win.MutationObserver,
      AbortController, URL, Intl, Date,
      navigator: { clipboard: { async writeText() {} } },
      setTimeout(fn: unknown) { const id = ++nextTimer; timers.set(id, fn); return id },
      clearTimeout(id: number) { timers.delete(id) },
      setInterval(fn: unknown) { const id = ++nextTimer; timers.set(id, fn); return id },
      clearInterval(id: number) { timers.delete(id) },
      async fetch(url: URL | string) {
        requests.push(String(url))
        return Response.json({ value: { accounts: [], selectedAccountId: null, running: true, verified: true }, error: null })
      },
    })
    const dispose = contribution!.mount({ runtimeId: outlet.id, assetBase: "http://localhost/panel/", conversations: api })
    try {
      await flush()
      const tablist = outlet.querySelector<HTMLElement>(`.${prefix}-vendor-tabs [role="tablist"]`)!
      const tab = (id: string) => tablist.querySelector<HTMLButtonElement>(`[data-tab-value="${id}"]`)
      const firstTabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      const chatId = mode === "requested" ? "requested-existing" : mode === "existing" ? "vendor-existing" : "vendor-new"
      expect(firstTabs.map(tab => tab.dataset.tabValue)).toEqual(mode === "requested"
        ? [`chat:${chatId}`, "accounts", "navigation"] : ["accounts", "navigation"])
      expect(outlet.querySelector(`.${prefix}-conversation-menu`)).toBeNull()
      const navigation = tab("navigation")!
      const navigator = outlet.querySelector<HTMLElement>(`.${prefix}-conversations-overlay`)!
      const accountPanel = outlet.querySelector<HTMLElement>(`.${prefix}-account-tab`)!
      if (mode === "requested") {
        expect(opened).toEqual(["requested-existing"])
        expect(tab(`chat:${chatId}`)?.getAttribute("aria-selected")).toBe("true")
      } else {
        expect(navigation.getAttribute("aria-selected")).toBe("true")
        expect(navigator.hidden).toBe(false)
        if (mode === "existing") {
          navigator.querySelector<HTMLButtonElement>(".hh-graph__node--chat")!.click()
        } else {
          navigator.querySelector<HTMLButtonElement>(".hh-graph__node--repo")!.click()
          await flush()
          expect(opened).toEqual([]) // Repo click creates a node; it must not open a Session.
          navigator.querySelector<HTMLButtonElement>('.hh-graph__node--chat[data-conversation-id="vendor-new"]')!.click()
        }
        await flush()
        expect(opened).toEqual([mode === "existing" ? "vendor-existing" : "vendor-new"])
        expect(tab(`chat:${chatId}`)?.getAttribute("aria-selected")).toBe("true")
        expect(navigator.hidden).toBe(true)
      }
      expect(tablist.querySelector("[data-close-chat]")).toBeNull()
      if (mode === "existing") {
        publishConversations([
          { id: chatId, repositoryPath: root, title: "Existing",
            chat_vendor: { extension_id: extensionId! } },
          { id: "vendor-second", repositoryPath: root, title: "Second",
            chat_vendor: { extension_id: extensionId! } },
        ])
        tab("navigation")!.click()
        await flush()
        navigator.querySelector<HTMLButtonElement>('[data-conversation-id="vendor-second"]')!.click()
        await flush()
        expect(opened).toEqual([chatId, "vendor-second"])
        tab("chat:" + chatId)!.click()
        await flush()
        expect(opened.at(-1)).toBe(chatId)
        // Removing a background conversation should leave the selected chat visible.
        publishConversations([{ id: chatId, repositoryPath: root, title: "Existing",
          chat_vendor: { extension_id: extensionId! } }])
        expect(tab("chat:vendor-second")).toBeNull()
        expect(tab("chat:" + chatId)?.getAttribute("aria-selected")).toBe("true")
        // Repo deletion must remove the selected tab even if an old chat
        // snapshot still contains the conversation.
        publishRepositories([])
        await flush()
        expect(tab("chat:" + chatId)).toBeNull()
        publishRepositories([{ path: root, name: "homegrowh_harness" }])
      } else {
        // Conversation deletion removes the selected tab without a manual X.
        publishConversations([])
        await flush()
        expect(tab("chat:" + chatId)).toBeNull()
      }
      expect(closed).toEqual([])
      expect(tab("navigation")?.getAttribute("aria-selected")).toBe("true")
      expect(navigator.hidden).toBe(false)
      // Account state/quotas bootstrap on mount even while Navigation is visible;
      // no user OAuth/login action may be triggered for an empty account vault.
      expect(requests.length).toBeGreaterThan(0)
      expect(requests.some(url => url.endsWith(directory === "codex_gateway" ? "/accounts" : "/state"))).toBe(true)
      expect(requests.some(url => /\/(?:login|add_account|select_account)$/.test(url))).toBe(false)
      tab("accounts")!.click()
      await flush()
      expect(tab("accounts")?.getAttribute("aria-selected")).toBe("true")
      expect(accountPanel.hidden).toBe(false)
      expect(outlet.querySelector<HTMLElement>(`.${prefix}-conversation-launcher`)!.hidden).toBe(true)
      const css = await readFile(resolve(root, `plugins/${directory}/src/ui/embedded.css`), "utf8")
      expect(css).toContain(`.${prefix}-vendor-tabs`)
      expect(css).not.toContain(`.${prefix}-vendor-tabs__tab`)
      const island = await readFile(resolve(root, "package/vendor-tab-ui/src/vendor_tabs.public.tsx"),"utf8")
      expect(island).toContain("hh-vendor-pill")
      expect(island).toContain("onPointerMove={pointerMove}")
      expect(island).toContain("role=\"tablist\"")
      expect(island).toContain("nativeUI(props,")
      expect(island).not.toContain("hh:vendor-pill-state")
      expect(css).toContain(`.${prefix}-account-tab[hidden] { display:none; }`)
      expect(css).toContain(`.${prefix}-conversations-overlay { position:absolute; inset:0;`)
      expect(accountPanel.querySelector(`.${prefix}-guide`)).not.toBeNull() // existing account renderer
      expect(requests.length).toBeGreaterThan(0)
      tab("navigation")!.click()
      await flush()
      expect(navigator.hidden).toBe(false)
      expect(accountPanel.hidden).toBe(true)
      expect(navigator.querySelectorAll(".hh-graph__node--repo")).toHaveLength(1)
      publishRepositories([{ path: root, name: "homegrowh_harness" },
        { path: "D:/second-repository", name: "second-repository" }])
      expect(navigator.querySelectorAll(".hh-graph__node--repo")).toHaveLength(2)
      publishRepositories([{ path: root, name: "homegrowh_harness" }])
      expect(navigator.querySelectorAll(".hh-graph__node--repo")).toHaveLength(1)
      publishConversations([{ id: "live", repositoryPath: root, title: "Live rename",
        chat_vendor: { extension_id: extensionId! } }])
      expect(navigator.querySelector(".hh-graph__node--chat")!.textContent).toBe("Live rename")
      publishConversations([])
      expect(navigator.querySelector(".hh-graph__node--chat")).toBeNull()
      expect(accountPanel.childElementCount).toBe(1) // account manager unmounted, not a second renderer
      expect(tab(`chat:${chatId}`)).toBeNull()
      tab("navigation")!.dispatchEvent(new win.KeyboardEvent("keydown", { key:"ArrowRight", bubbles:true }))
      expect(tab("accounts")?.getAttribute("aria-selected")).toBe("true")
      tab("accounts")!.dispatchEvent(new win.KeyboardEvent("keydown", { key:"End", bubbles:true }))
      expect(tab("navigation")?.getAttribute("aria-selected")).toBe("true")
      expect(presentations).toContain("chat")
      expect(presentations.at(-1)).toBe("overlay")
      expect(opened).toHaveLength(mode === "existing" ? 3 : 1)
      // Tab close never deletes a conversation or cancels a Session.
    } finally { dispose(); await win.happyDOM.close() }
    expect(conversationListeners.size).toBe(0)
    expect(repositoryListener).toBeUndefined()
    expect(repositoryListeners.size).toBe(0)
    expect(win.document.querySelector(`.${prefix}-account-tab`)).toBeNull()
    expect(timers.size).toBe(0)
  })
}
}


test("vendor Workspace delegate renders into the granted outlet and never calls the Host tab API", async () => {
  const source = await readFile(resolve(root, "package/chat-workspace/src/ui/runtime.public.tsx"), "utf8")
  const start = source.indexOf("useEffect(() => window.desktopNative.vendorConversations?.register({")
  const end = source.indexOf("}), [])", start)
  expect(start).toBeGreaterThan(0)
  const delegate = source.slice(start, end)
  expect(delegate).toContain("inlineViews.current.set(surface.surfaceId")
  expect(delegate).not.toMatch(/pages[?.]|openSidebar|openPage|openTab/)
  expect(source).toContain("document.getElementById(surface.slotId)")
  expect(source).toContain('kind: "vendor"')
  expect(source).toContain('<NativeChatPanel key={`${surface.surfaceId}:${conversation.id}`}')
})
