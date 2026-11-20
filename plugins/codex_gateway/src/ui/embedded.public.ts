
import { createPluginLanguage } from "@hh/desktop-protocol/plugin-language"
import type { VendorConversationAPI } from "@hh/desktop-protocol/types"
import type { VendorTabValue, VendorChatTab, MountedVendorTabs } from "@hh/vendor-tab-ui/types"
import { createVendorConversationTabTitle } from "@hh/desktop-protocol/vendor-title"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import vi from "../i18n/vi.json"
import en from "../i18n/en.json"


import { createConversationNavigationUI } from "@hh/vendor-tab-ui/canvas"

import { createGuide } from "./embedded.guide.support_public.js"

const locale = createPluginLanguage({ vi, en })
const guideErrors = { normalizeError: normalize_error, isError: is_hh_error }
type Context = { runtimeId: string; assetBase: string; conversations?: VendorConversationAPI }
declare global {
  interface Window {
    hostViewRegistry: {
      openExternalUrl(extensionId: string, url: string): Promise<void>
      register(entry: { extensionId: string; viewIds: string[];
        language?: { setLocale(locale: "vi" | "en"): void };
        mount(context: Context): () => void }): void
    }
  }
}

window.hostViewRegistry.register({ extensionId: "codex-gateway",
  viewIds: ["codex-gateway.setup"], language: locale.language,
  mount({ runtimeId, assetBase, conversations }) {
    const outlet = document.getElementById(runtimeId)
    if (!outlet) throw { source: "codex_gateway.ui", operation: "mount", type: "state_error",
      message: "Codex panel outlet not found", data: [{ runtimeId }], causes: [] }
    // Standalone/older Hosts still use the existing account surface.
    if (!conversations) {
      const accounts = createGuide(outlet, assetBase, guideErrors), stopLanguage = locale.attach(outlet)
      return () => { stopLanguage(); accounts.dispose() }
    }
    // Web exposes only the shared Workspace ChatContainer, never a vendor chat
    // panel. The Desktop contract continues using extension_panel unchanged.
    const webOpen = conversations.web?.openInPrimaryChat
    const canvasConversations: VendorConversationAPI = webOpen
      ? { ...conversations, open: ({ conversationId }) => webOpen({ conversationId }) }
      : conversations
    outlet.classList.add("cw-vendor-panel")
    const launcher = document.createElement("section")
    launcher.className = "cw-conversation-launcher"
    const title = document.createElement("h2"); title.textContent = "OpenAI Codex"
    const status = document.createElement("pre"); status.setAttribute("role", "status")
    const openButton = document.createElement("button"); openButton.type = "button"; openButton.textContent = "Mở hội thoại"
    launcher.append(title, openButton, status); outlet.append(launcher)
    // This extension's floating pill is independent of the Host's outer tabs.
    const tabs = document.createElement("div"); tabs.className = "cw-vendor-tabs"
    outlet.append(tabs)
    const accountPanel = document.createElement("section"); accountPanel.className = "cw-account-tab"
    accountPanel.hidden = true; accountPanel.setAttribute("role", "tabpanel")
    accountPanel.setAttribute("aria-label", "Codex · Quản lý tài khoản")
    const content = document.createElement("div"); content.className = "cw-account-dialog__content"
    accountPanel.append(content); outlet.append(accountPanel)
    let disposed = false, busy = false, activeTab: VendorTabValue = "navigation"
    let astryxTabs: MountedVendorTabs | undefined
    let tabRevision = 0
    let openSelectionRevision = 0
    let nativeOpenQueue: Promise<void> = Promise.resolve()
    let openChats: VendorChatTab[] = []
    let knownTitles = new Map<string, string>()
    let knownRepositoryPaths = new Map<string, string>()
    let repositoryPaths = new Set<string>()
    let repositoriesReady = false
    launcher.hidden = true
    let disposeAccounts: (() => void) | undefined
    let dismissAccounts: (() => void) | undefined
    const releaseAccounts = () => {
      disposeAccounts?.(); disposeAccounts = undefined; dismissAccounts = undefined; content.replaceChildren()
    }
    const reflectIndicator = (indicator: {status: 'loading' | 'connected'; initial?: string;
      quota?: {label: string; remainingPercent: number}[]} | null) => {
      if (disposed) return
      astryxTabs?.setAccountIndicator(indicator ?? undefined)
    }
    const startAccounts = () => {
      if (disposed || disposeAccounts) return
      astryxTabs?.setAccountIndicator({status: "loading"})
      const accounts = createGuide(content, assetBase, guideErrors, reflectIndicator)
      const stopLanguage = locale.attach(content)
      disposeAccounts = () => { stopLanguage(); accounts.dispose() }
      dismissAccounts = accounts.dismissTransient
    }
    const tabTitle = createVendorConversationTabTitle(conversations, cause => {
      if (!disposed) { status.setAttribute("role", "alert"); status.textContent =
        JSON.stringify(normalize_error(cause, { source: "codex_gateway.ui", operation: "conversation_title" }), null, 2) }
    })
    const navigation = createConversationNavigationUI(outlet, canvasConversations, {
      vendorId: "codex-gateway", prefix: "cw", label: "Codex", onOpen(id) {
        if (!webOpen) showChat(id)
      },
      onHide() {
        if (activeTab === "navigation" && openChats.length) selectTab(`chat:${openChats.at(-1)!.id}`)
      },
      reportError(cause) { return normalize_error(cause, {
        source: "codex_gateway.ui", operation: "conversation_navigation",
      }) },
    })
    const activateTab = (next: VendorTabValue) => {
      if (disposed) return
      const previous = activeTab
      if (previous !== next) { ++tabRevision; ++openSelectionRevision }
      activeTab = next
      if (previous === "navigation" && next !== "navigation") navigation.hide()
      if (previous === "accounts" && next !== "accounts") dismissAccounts?.()
      // The account controller lives for this mount, including navigation and chat tabs.
      launcher.hidden = true
      accountPanel.hidden = next !== "accounts"
      astryxTabs?.setState(next, openChats)
      conversations.setPresentation(next.startsWith("chat:") ? "chat" : "overlay")
      if (next === "accounts") startAccounts()
      if (next === "navigation") void navigation.show()
    }
    // A tab is a view of one confirmed Workspace owner, never a permanent Chat slot.
    const showChat = (id: string) => {
      if (disposed) return
      if (!openChats.some(chat => chat.id === id)) {
        openChats = [...openChats, { id, title: knownTitles.get(id) ?? "Hội thoại" }]
      }
      activateTab(`chat:${id}`)
      tabTitle.select(id)
    }
    const reportChat = (cause: unknown) => {
      if (disposed) return
      status.setAttribute("role", "alert")
      status.textContent = JSON.stringify(normalize_error(cause, {
        source: "codex_gateway.ui", operation: "vendor_tab",
      }), null, 2)
    }
    const selectTab = (next: VendorTabValue) => {
      if (disposed) return
      if (!next.startsWith("chat:") || next === activeTab) { activateTab(next); return }
      const id = next.slice("chat:".length)
      if (!openChats.some(chat => chat.id === id)) return
      // Serialize native rebinds. A stale completion cannot steal another tab.
      const intent = ++openSelectionRevision
      nativeOpenQueue = nativeOpenQueue.catch(() => {}).then(async () => {
        if (disposed || intent !== openSelectionRevision) return
        await conversations.open({ conversationId: id, target: "extension_panel" })
        if (!disposed && intent === openSelectionRevision) showChat(id)
      })
      void nativeOpenQueue.catch(reportChat)
    }
    // Tab membership is derived exclusively from the live Workspace catalogs.
    // Removing a conversation or its repository removes its tab automatically.
    const reconcileTabs = () => {
      if (disposed) return
      const updated = openChats.filter(chat => knownTitles.has(chat.id) &&
        (!repositoriesReady || repositoryPaths.has(knownRepositoryPaths.get(chat.id) ?? "")))
        .map(chat => ({ ...chat, title: knownTitles.get(chat.id)! }))
      if (updated.length === openChats.length && updated.every((chat, i) =>
        chat.id === openChats[i]?.id && chat.title === openChats[i]?.title)) return
      openChats = updated
      if (activeTab.startsWith("chat:") &&
        !openChats.some(chat => "chat:" + chat.id === activeTab)) activateTab("navigation")
      else astryxTabs?.setState(activeTab, openChats)
    }
    const stopChats = conversations.subscribeConversations(values => {
      if (disposed) return
      knownTitles = new Map(values.map(chat => [chat.id, chat.title]))
      knownRepositoryPaths = new Map(values.map(chat => [chat.id, chat.repositoryPath]))
      reconcileTabs()
    })
    const stopRepositories = conversations.subscribeRepositories(values => {
      if (disposed) return
      repositoryPaths = new Set(values.map(repo => repo.path))
      repositoriesReady = true
      reconcileTabs()
    })
    if (!window.hhVendorAstryxTabList)
      throw new Error("Meta Astryx TabList asset was not loaded for Codex")
    const inspectAccounts = () => selectTab("accounts")
    astryxTabs = window.hhVendorAstryxTabList.mount(tabs, {
      value:"navigation", chats:[], label:"Codex · Chế độ hiển thị", extensionId:"codex-gateway",
      onAccountDoubleClick: inspectAccounts,
      nativeUI: (props, onAction) => conversations.ui.mount({
        id: "mode-switcher", placement: "chat.overlay", component: "mode-pill", props, onAction,
      }), onChange: selectTab,
    })
    const openChat = async () => {
      if (disposed || busy) return
      if (webOpen) return // Web opens only through its single primary ChatContainer.
      const initialTabRevision = tabRevision
      busy = true; openButton.disabled = true
      try {
        const id = conversations.initialConversationId
        if (!id) { selectTab("navigation"); return }
        await conversations.open({ conversationId: id, target: "extension_panel" })
        if (!disposed) {
          if (tabRevision === initialTabRevision) showChat(id)
          else {
            if (!openChats.some(chat => chat.id === id))
              openChats = [...openChats, { id, title: knownTitles.get(id) ?? "Hội thoại" }]
            astryxTabs?.setState(activeTab, openChats)
          }
          // An asynchronous initial open must not steal focus from an
          // account/navigation tab the user selected while it was loading.
          // An explicit Host navigation may start while the user opens another tab.
          tabTitle.select(id)
          status.setAttribute("role", "status"); status.textContent = "Hội thoại do Chat Workspace quản lý."
        }
      } catch (cause) {
        if (!disposed) { status.setAttribute("role", "alert"); status.textContent = JSON.stringify(normalize_error(cause,
          { source: "codex_gateway.ui", operation: "open_conversation" }), null, 2) }
      } finally { busy = false; if (!disposed) openButton.disabled = false }
    }
    openButton.addEventListener("click", () => selectTab("navigation"))
    // The empty extension always opens its navigation canvas first.
    activateTab("navigation")
    // Restore saved credentials and quota on mount, even while Accounts stays hidden.
    startAccounts()
    if (conversations.initialConversationId) void openChat()
    return () => {
      disposed = true; stopChats(); stopRepositories(); tabTitle.dispose(); navigation.dispose()
      releaseAccounts(); astryxTabs?.dispose()
      accountPanel.remove(); tabs.remove(); launcher.remove(); outlet.classList.remove("cw-vendor-panel")
    }
  },
})
