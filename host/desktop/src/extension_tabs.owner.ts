import { createElement, AppWindow, ArrowLeft, ArrowRight, Plus, RotateCw, X } from "lucide"
import type { HostPage, HostPageCommand } from "@hh/desktop-protocol/types"
import { tabThrobberPath } from "./tab_throbber.shared_leaf.js"
import type { HostOverlayStack } from "./host_overlay_stack.contract.js"

/** Read-only tab-directory contract. This renderer does not depend on catalog
 * persistence, publication, validated process entries or install state logic. */
type TabCatalogEntry = {
  id: string; name: string; description: string; icon: string; iconUrl?: string
  installed: boolean; view: string; capability: string
  searchFallback?: boolean; switchLifecycle?: "retain" | "dispose"
  startup?: "retain"; tabMode?: "independent"; overview?: { label: string }
}

export const EXTENSION_STORE_ID = "extensions"
// Same overflow-reveal speed as the conversation titles in D:/md_ai.
const TAB_TITLE_SPEED_PX_PER_SECOND = 36

const element = (tag: string, className: string) => {
  const node = document.createElement(tag)
  node.className = className
  return node
}

/** Host-owned tab chrome. Independent extensions keep keyed pages under one
 * contribution mount; tab creation/selection/close dispatches per-key events. */
export function createExtensionTabs(options: {
  icon(name: string, iconUrl?: string): Element
  open(id: string, tabKey: number): void
  home(): void
  refresh(): void
  close(id: string): void
  lifecycleOf?(id: string): "dispose" | "retain" | undefined
  tabModeOf?(id: string): "independent" | undefined
  searchSubmit(id: string, key: number, query: string): void
  searchActivate(id: string, key: number, url?: string): void
  searchClose(id: string, key: number): void
  searchHistory?: { list(): Promise<string[]>; remember(query: string): Promise<string[]> }
  overlays?: HostOverlayStack
  overlayLayer?: number
  onHistoryError?(cause: unknown): void
  pageActivated?(): void
}) {
  const content = document.getElementById("hh-extension-content")!
  let strip = document.getElementById("hh-extension-tabs")
  if (!strip) {
    // Browser fixtures for the legacy extension owner may have no Host header.
    strip = element("div", "hh-extension-tabs")
    content.parentElement?.prepend(strip)
  }
  const home = element("section", "extension-home")
  home.id = "hh-extension-home"
  const syncTitleOverflow = () => {
    for (const viewport of strip!.querySelectorAll<HTMLElement>(".hh-extension-tab-title")) {
      const text = viewport.querySelector<HTMLElement>(".hh-extension-tab-title-text")
      if (!text || viewport.clientWidth <= 0) continue
      const hiddenWidth = Math.max(0, Math.ceil(text.scrollWidth - viewport.clientWidth))
      viewport.classList.toggle("is-overflowing", hiddenWidth > 0)
      if (hiddenWidth === 0) {
        viewport.style.removeProperty("--hh-tab-title-shift")
        viewport.style.removeProperty("--hh-tab-title-duration")
      } else {
        viewport.style.setProperty("--hh-tab-title-shift", `${-hiddenWidth}px`)
        viewport.style.setProperty("--hh-tab-title-duration",
          `${Math.max(1, Math.round(hiddenWidth / TAB_TITLE_SPEED_PX_PER_SECOND * 1000))}ms`)
      }
    }
  }
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncTitleOverflow)
  resize?.observe(strip)
  const toolbar = element("div", "hh-extension-searchbar")
  const navigation = element("div", "hh-extension-navigation")
  const control = (label: string, icon: SVGElement, action: () => void) => {
    const button = element("button", "hh-extension-nav-button") as HTMLButtonElement
    button.type = "button"
    button.title = label
    button.setAttribute("aria-label", label)
    button.append(icon)
    button.addEventListener("click", action)
    navigation.append(button)
    return button
  }
  const history: (string | null)[] = [null]
  let historyIndex = 0
  let historyTarget: string | null | undefined
  const visit = (index: number) => {
    if (index < 0 || index >= history.length) return
    historyIndex = index
    historyTarget = history[index]
    if (historyTarget === null) options.home()
    else options.open(historyTarget!, activeKey)
  }
  const back = control("Quay lại", createElement(ArrowLeft, { width: 16, height: 16 }), () => visit(historyIndex - 1))
  const forward = control("Tiến tới", createElement(ArrowRight, { width: 16, height: 16 }), () => visit(historyIndex + 1))
  control("Làm mới danh sách", createElement(RotateCw, { width: 16, height: 16 }), options.refresh)
  const search = document.createElement("input")
  search.type = "search"
  search.placeholder = "Tìm Extension hoặc tìm trên web"
  search.setAttribute("aria-label", "Tìm Extension hoặc từ khóa web")
  const searchField = element("div", "hh-extension-search-field")
  const recentMenu = element("div", "hh-extension-search-history")
  recentMenu.hidden = true
  const setRecentOpen = (open: boolean) => {
    if (open) recentOverlay?.activate()
    const visible = open && (!recentOverlay || recentOverlay.isActive())
    recentMenu.hidden = !visible
    if (!visible) recentOverlay?.deactivate()
  }
  const recentOverlay = options.overlays?.register({
    id: "host:tab-search-history", parentId: "host:right-panel",
    layer: options.overlayLayer ?? 80, group: "host:right-panel-menu",
    onDismiss(reason) {
      setRecentOpen(false)
      if (reason === "escape" && search.isConnected) search.focus()
    },
  })
  const recentItems = element("div", "hh-extension-search-history-items")
  recentMenu.append(recentItems)
  searchField.append(search, recentMenu)
  toolbar.append(navigation, searchField)
  const list = element("div", "hh-extension-home-list")
  home.append(toolbar, list)
  content.prepend(home)

  // New tab is a vacant slot, not a permanent tab beside the extensions.
  // Every tab can become an extension; the next "+" adds another vacant slot.
  type Tab = { key: number; extensionId: string | null; searchTab?: boolean; query?: string;
    title?: string; faviconUrl?: string; url?: string; loading?: boolean;
    page?: { ownerId: string; id: string; outlet: HTMLElement } }
  let nextKey = 1
  const tabs: Tab[] = [{ key: nextKey++, extensionId: null }]
  let activeKey = tabs[0]!.key
  const pageOwners = new Map<string, (command: HostPageCommand) => void>()
  const hidePages = () => { for (const tab of tabs) if (tab.page) { tab.page.outlet.hidden = true; tab.page.outlet.inert = true } }
  const pageCommand = (tab: Tab, action: HostPageCommand["action"]) => {
    if (tab.page) pageOwners.get(tab.page.ownerId)?.({ action, tabKey: tab.key,
      pageId: tab.page.id, slotId: tab.page.outlet.id })
  }
  const pageError = (operation: string, message: string) => ({
    source: "desktop", operation, type: "validation_error", message, data: [], causes: [],
  })
  const validPage = (page: HostPage) => {
    if (!page || typeof page.id !== "string" || !page.id || page.id.length > 256
      || typeof page.title !== "string" || !page.title || page.title.length > 512)
      throw pageError("host_page", "Invalid page identity or title")
  }
  type Tool = { id: string; name: string; icon: string; iconUrl?: string; description: string; label?: string }
  let searchProviderId: string | null = null
  let browserProviderId: string | null = null
  let recentSearches: string[] = []
  let disposed = false
  const renderRecent = () => {
    recentItems.replaceChildren()
    const phrase = search.value.trim().toLocaleLowerCase()
    for (const query of recentSearches) {
      if (phrase && !query.toLocaleLowerCase().includes(phrase)) continue
      const button = element("button", "hh-extension-search-history-item") as HTMLButtonElement
      button.type = "button"
      button.textContent = query
      button.title = query
      button.disabled = searchProviderId === null
      button.addEventListener("mousedown", event => event.preventDefault())
      button.addEventListener("click", () => submitSearch(query, false))
      recentItems.append(button)
    }
    setRecentOpen(recentItems.childElementCount > 0 &&
      searchField.contains(document.activeElement))
  }
  const initialHistory = options.searchHistory?.list()
    .then(value => {
      if (!disposed) { recentSearches = value; renderRecent() }
    }).catch(cause => options.onHistoryError?.(cause))
  let pendingHistory = initialHistory ?? Promise.resolve()
  const recordSearch = (query: string) => {
    if (!options.searchHistory || query.length > 256) return
    pendingHistory = pendingHistory.then(async () => {
      const entries = await options.searchHistory!.remember(query)
      if (!disposed) { recentSearches = entries; renderRecent() }
    }).catch(cause => options.onHistoryError?.(cause))
  }
  const declaredLifecycle = new Map<string, "dispose" | "retain">()
  const declaredTabMode = new Map<string, "independent">()
  const independent = (id: string | null) => id !== null &&
    ((options.tabModeOf?.(id) ?? declaredTabMode.get(id)) === "independent"
      || id === browserProviderId)
  let tools: Tool[] = [{ id: EXTENSION_STORE_ID, name: "Extensions",
    icon: "extensions", description: "Quản lý tiện ích mở rộng" }]
  const activeTab = () => tabs.find(tab => tab.key === activeKey)!
  const openTab = (tab: Tab) => {
    activeKey = tab.key
    renderTabs()
    hidePages()
    if (tab.page) {
      options.pageActivated?.()
      tab.page.outlet.hidden = false; tab.page.outlet.inert = false
      pageCommand(tab, "activate")
    } else if (tab.extensionId !== null && independent(tab.extensionId))
      options.searchActivate(tab.extensionId, tab.key, tab.url ?? tab.query)
    else if (tab.extensionId === null) options.home()
    else options.open(tab.extensionId, tab.key)
  }
  const createTab = () => {
    const tab = { key: nextKey++, extensionId: null }
    tabs.push(tab)
    openTab(tab)
  }
  const closeTab = (key: number) => {
    const index = tabs.findIndex(tab => tab.key === key)
    if (index < 0) return
    const closedTab = tabs[index]!
    const closedId = closedTab.extensionId
    const wasActive = activeKey === key
    tabs.splice(index, 1)
    if (closedTab.page) {
      try { pageCommand(closedTab, "close") }
      finally { closedTab.page.outlet.remove() }
    }
    // One lifecycle decision for every tab, including Browser search pages.
    // Only X may dispose; switching, hiding, and history never invoke this.
    const lifecycle = closedId
      ? options.lifecycleOf?.(closedId) ?? declaredLifecycle.get(closedId) ?? "dispose"
      : "dispose"
    if (closedId !== null && independent(closedId) && lifecycle === "dispose")
      options.searchClose(closedId, key)
    if (!tabs.length) tabs.push({ key: nextKey++, extensionId: null })
    // Only an explicit X is allowed to dispose an extension. Navigation,
    // replacing a slot, and hiding the Right Panel never call this callback.
    if (lifecycle === "dispose" && closedId && closedId !== EXTENSION_STORE_ID &&
        !tabs.some(tab => tab.extensionId === closedId)) options.close(closedId)
    if (wasActive) openTab(tabs[Math.min(index, tabs.length - 1)]!)
    else renderTabs()
  }
  const addTab = element("button", "hh-extension-tab-add") as HTMLButtonElement
  addTab.type = "button"
  addTab.title = "Tab mới"
  addTab.setAttribute("aria-label", "Tab mới")
  addTab.append(createElement(Plus, { width: 19, height: 19, "aria-hidden": "true" }))
  addTab.addEventListener("click", createTab)
  strip.append(addTab)
  const tabNodes = new Map<number, { wrapper: HTMLElement; select: HTMLButtonElement;
    label: HTMLElement; close: HTMLButtonElement; iconKey: string }>()
  const animating = new Map<number, { path: SVGPathElement; started: number }>()
  const animationView = document.defaultView
  let animationFrame: number | null = null
  const animate = (now: number) => {
    animationFrame = null
    for (const { path, started } of animating.values())
      path.setAttribute("d", tabThrobberPath(now - started))
    if (animating.size) animationFrame = animationView!.requestAnimationFrame(animate)
  }
  const syncAnimation = () => {
    if (animating.size && animationFrame === null)
      animationFrame = animationView!.requestAnimationFrame(animate)
    else if (!animating.size && animationFrame !== null) {
      animationView!.cancelAnimationFrame(animationFrame)
      animationFrame = null
    }
  }
  const makeIcon = (slot: Tab, fallback: Element): Element => {
    if (slot.loading) {
      const throbber = element("span", "hh-extension-tab-throbber")
      throbber.setAttribute("role", "status")
      throbber.setAttribute("aria-label", "Đang tải trang")
      const arc = document.createElementNS("http://www.w3.org/2000/svg", "svg")
      arc.setAttribute("viewBox", "0 0 16 16")
      arc.setAttribute("aria-hidden", "true")
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
      path.setAttribute("d", tabThrobberPath(0))
      arc.append(path)
      throbber.append(arc)
      if (animationView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        path.setAttribute("d", tabThrobberPath(1000))
      } else {
        animating.set(slot.key, { path, started: animationView!.performance.now() })
      }
      return throbber
    }
    if (slot.faviconUrl) {
      const favicon = element("img", "hh-extension-tab-favicon") as HTMLImageElement
      favicon.alt = ""
      favicon.addEventListener("error", () => favicon.replaceWith(fallback))
      favicon.src = slot.faviconUrl
      return favicon
    }
    return fallback
  }
  const renderTabs = () => {
    const live = new Set(tabs.map(slot => slot.key))
    for (const [key, node] of tabNodes) {
      if (live.has(key)) continue
      node.wrapper.remove()
      tabNodes.delete(key)
      animating.delete(key)
    }
    for (const slot of tabs) {
      const entry = tools.find(item => item.id === slot.extensionId)
      const title = slot.page ? slot.title! : entry
        ? slot.title ?? (slot.searchTab ? (slot.query || "Tab mới")
          : (slot.extensionId === browserProviderId ? "Tab mới" : entry.name))
        : "New tab"
      const iconKey = !entry ? "vacant"
        : slot.loading ? "loading"
        : slot.faviconUrl ? "favicon:" + slot.faviconUrl
        : "extension:" + entry.id + ":" + entry.icon + ":" + (entry.iconUrl ?? "")
      let node = tabNodes.get(slot.key)
      if (!node) {
        const wrapper = element("div", "hh-extension-tab")
        wrapper.dataset.tabKey = String(slot.key)
        const select = element("button", "hh-extension-tab-select") as HTMLButtonElement
        select.type = "button"
        select.setAttribute("role", "tab")
        const label = element("span", "hh-extension-tab-title")
        label.append(element("span", "hh-extension-tab-title-text"))
        select.append(label)
        // A tab's DOM identity stays stable across all Host renders. A
        // loading throbber must not restart when another tab changes.
        select.addEventListener("click", () => {
          const target = tabs.find(item => item.key === slot.key)
          if (target && activeKey !== target.key) openTab(target)
        })
        const close = element("button", "hh-extension-tab-close") as HTMLButtonElement
        close.type = "button"
        close.append(createElement(X, { width: 14, height: 14, "aria-hidden": "true" }))
        close.addEventListener("click", () => closeTab(slot.key))
        wrapper.append(select, close)
        strip!.insertBefore(wrapper, addTab)
        node = { wrapper, select, label, close, iconKey: "" }
        tabNodes.set(slot.key, node)
      }
      node.wrapper.dataset.active = String(activeKey === slot.key)
      node.select.setAttribute("aria-selected", String(activeKey === slot.key))
      node.select.title = title
      const text = node.label.querySelector<HTMLElement>(".hh-extension-tab-title-text")!
      if (text.textContent !== title) text.textContent = title
      node.close.title = `Đóng tab ${title}`
      node.close.setAttribute("aria-label", node.close.title)
      if (node.iconKey !== iconKey) {
        animating.delete(slot.key)
        const fallback = entry ? options.icon(entry.icon, entry.iconUrl)
          : createElement(AppWindow, { width: 15, height: 15, "aria-hidden": "true" })
        const icon = entry ? makeIcon(slot, fallback) : fallback
        const previous = node.select.firstElementChild
        if (previous === node.label) node.select.prepend(icon)
        else previous?.replaceWith(icon)
        node.iconKey = iconKey
      }
    }
    syncAnimation()
    syncTitleOverflow()
  }
  const renderHome = () => {
    list.replaceChildren()
    const phrase = search.value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    for (const entry of tools) {
      const words = `${entry.name} ${entry.description} ${entry.id}`
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      if (phrase && !words.includes(phrase)) continue
      const button = element("button", "hh-extension-home-entry") as HTMLButtonElement
      button.type = "button"
      button.dataset.extensionId = entry.id
      const mark = element("span", "hh-extension-home-icon")
      mark.append(options.icon(entry.icon, entry.iconUrl))
      const title = element("span", "hh-extension-home-name")
      title.textContent = entry.label ?? entry.name
      button.append(mark, title)
      button.title = entry.description || entry.name
      button.addEventListener("click", () => options.open(entry.id, activeKey))
      list.append(button)
    }
  }
  // Extension-owned page metadata only changes tab presentation, never navigation or lifecycle.
  const metadataTarget = document.defaultView
  const onTabMetadata = (event: Event) => {
    const detail = (event as CustomEvent).detail
    if (!detail || typeof detail.extensionId !== "string" || typeof detail.title !== "string") return
    const slot = Number.isSafeInteger(detail.tabKey)
      ? tabs.find(tab => tab.key === detail.tabKey)
      : (independent(detail.extensionId) && detail.extensionId !== browserProviderId
        ? undefined
        : tabs.find(tab => tab.extensionId === detail.extensionId && !tab.page
          && !tab.searchTab))
    if (!slot || slot.extensionId !== detail.extensionId) return
    const previousTitle = slot.title
    const previousFavicon = slot.faviconUrl
    const previousLoading = slot.loading
    if (slot.extensionId === browserProviderId && typeof detail.url === "string") {
      try {
        const url = new URL(detail.url)
        if ((url.protocol === "https:" || url.protocol === "http:") &&
          !url.username && !url.password) slot.url = url.href
      } catch { /* Do not retain non-webview URLs. */ }
    }
    slot.title = detail.title.trim().slice(0, 240) || undefined
    if (typeof detail.loading === "boolean") slot.loading = detail.loading
    if (detail.faviconUrl === null) slot.faviconUrl = undefined
    else if (typeof detail.faviconUrl === "string" && detail.faviconUrl.length <= 2048) {
      try {
        const url = new URL(detail.faviconUrl)
        slot.faviconUrl = (url.protocol === "https:" || url.protocol === "http:")
          && !url.username && !url.password ? url.href : undefined
      } catch { slot.faviconUrl = undefined }
    }
    // Keyed rendering preserves the same tab, icon, and running CSS animation.
    if (slot.loading !== previousLoading ||
      slot.faviconUrl !== previousFavicon || slot.title !== previousTitle) renderTabs()
  }
  metadataTarget?.addEventListener("hh:extension-tab-metadata", onTabMetadata)
  const submitSearch = (query: string, typed: boolean) => {
    query = query.trim()
    if (!query || !searchProviderId) return
    // Suggestions are only activated by clicking; Enter searches via the
    // extension declared as the search fallback.
    let slot = activeTab()
    if (slot.extensionId !== null || slot.page) {
      slot = { key: nextKey++, extensionId: null }
      tabs.push(slot)
    }
    slot.extensionId = searchProviderId
    slot.searchTab = true
    slot.query = query
    activeKey = slot.key
    renderTabs()
    options.searchSubmit(searchProviderId, slot.key, query)
    if (typed) recordSearch(query)
    search.value = ""
    renderHome()
    setRecentOpen(false)
  }
  search.addEventListener("input", () => { renderHome(); renderRecent() })
  search.addEventListener("focus", renderRecent)
  searchField.addEventListener("focusout", event => {
    if (!searchField.contains(event.relatedTarget as Node | null)) setRecentOpen(false)
  })
  search.addEventListener("keydown", event => {
    if (event.key === "Escape") { setRecentOpen(false); return }
    if (event.key !== "Enter" || event.isComposing) return
    if (!search.value.trim() || !searchProviderId) return
    event.preventDefault()
    submitSearch(search.value, true)
  })
  renderTabs()
  return {
    home,
    hidePages,
    hasActivePage: () => !!activeTab().page,
    registerPages(ownerId: string, receive: (command: HostPageCommand) => void) {
      if (typeof ownerId !== "string" || !ownerId || ownerId.length > 256
        || typeof receive !== "function" || pageOwners.has(ownerId))
        throw pageError("register_pages", "Invalid or duplicate page owner")
      pageOwners.set(ownerId, receive)
      return () => {
        if (pageOwners.get(ownerId) !== receive) return
        try { for (const tab of [...tabs]) if (tab.page?.ownerId === ownerId) closeTab(tab.key) }
        finally { pageOwners.delete(ownerId) }
      }
    },
    openPage(ownerId: string, page: HostPage) {
      validPage(page)
      if (!pageOwners.has(ownerId)) throw pageError("open_page", "Page owner is not registered")
      let tab = tabs.find(candidate => candidate.page?.ownerId === ownerId && candidate.page.id === page.id)
      if (!tab) {
        const outlet = element("section", "hh-owner-page")
        const key = nextKey++
        outlet.id = `hh-owner-page-${key}`
        outlet.hidden = true
        content.append(outlet)
        tab = { key, extensionId: null, page: { ownerId, id: page.id, outlet } }
        tabs.push(tab)
      }
      tab.title = page.title
      openTab(tab)
    },
    closePage(ownerId: string, pageId: string) {
      const tab = tabs.find(candidate => candidate.page?.ownerId === ownerId && candidate.page.id === pageId)
      if (tab) closeTab(tab.key)
    },
    updatePage(ownerId: string, page: HostPage) {
      validPage(page)
      for (const tab of tabs) if (tab.page?.ownerId === ownerId && tab.page.id === page.id) tab.title = page.title
      renderTabs()
    },
    openNewPage(id: string) {
      // Overview opens another page for independently keyed extensions.
      // Reuse only a vacant slot; never replace an existing page.
      if (!independent(id) || !tools.some(entry => entry.id === id)) return false
      let slot = activeTab()
      if (slot.extensionId !== null || slot.page) {
        slot = { key: nextKey++, extensionId: null }
        tabs.push(slot)
      }
      slot.extensionId = id
      openTab(slot)
      return true
    },
    activeExtensionPage(id: string) {
      const slot = activeTab()
      return slot.extensionId === id ? { key: slot.key, url: slot.url ?? slot.query } : null
    },
    // Host tabs retain the last browser URL across a contribution remount.
    activeBrowserPage(id: string) {
      const slot = activeTab()
      return slot.extensionId === id && id === browserProviderId
        ? { key: slot.key, url: slot.url ?? slot.query } : null
    },
    isActiveTab(key: number) { return activeKey === key },
    // The Host keeps the selected tab in memory while the Right Panel is hidden.
    // Reopening navigates back to that tab without manufacturing a New tab.
    reopen() { openTab(activeTab()) },
    dispose() {
      disposed = true
      recentOverlay?.destroy()
      for (const tab of tabs) if (tab.page) {
        try { pageCommand(tab, "close") } finally { tab.page.outlet.remove() }
      }
      pageOwners.clear()
      resize?.disconnect()
      metadataTarget?.removeEventListener("hh:extension-tab-metadata", onTabMetadata)
      animating.clear()
      syncAnimation()
    },
    update(entriesNext: TabCatalogEntry[]) {
      declaredLifecycle.clear()
      declaredTabMode.clear()
      for (const entry of entriesNext)
        declaredLifecycle.set(entry.id, entry.switchLifecycle ??
          (entry.startup === "retain" ? "retain" : "dispose"))
      for (const entry of entriesNext) if (entry.tabMode === "independent")
        declaredTabMode.set(entry.id, "independent")
      searchProviderId = entriesNext.find(entry => entry.installed && entry.searchFallback)?.id ?? null
      renderRecent()
      browserProviderId = entriesNext.find(entry => entry.installed && (
        entry.capability === "panel.browser" || entry.searchFallback))?.id ?? null
      tools = [
        ...entriesNext.filter(entry => entry.installed && entry.view === "right.panel")
          .map(entry => ({ id: entry.id, name: entry.name, icon: entry.icon,
            iconUrl: entry.iconUrl, description: entry.description, label: entry.overview?.label })),
        { id: EXTENSION_STORE_ID, name: "Extensions",
          icon: "extensions", description: "Quản lý tiện ích mở rộng" },
      ]
      // An uninstalled extension becomes a vacant tab, preserving its place.
      for (const tab of tabs) {
        if (tab.extensionId !== null &&
          !tools.some(entry => entry.id === tab.extensionId)) {
          tab.extensionId = null
          // Uninstall erases the tab's browsing metadata as well as its
          // contribution. Reinstall must start from an empty Browser tab.
          tab.searchTab = undefined
          tab.query = undefined
          tab.title = undefined
          tab.faviconUrl = undefined
          tab.loading = undefined
          tab.url = undefined
        }
      }
      renderTabs()
      renderHome()
    },
    select(id: string | null, requestedTabKey?: number) {
      hidePages()
      if (id !== null) {
        const slot = activeTab()
        // A pending async activation must select the exact slot that
        // initiated it, never another same-extension tab.
        const requested = requestedTabKey === undefined ? null
          : tabs.find(tab => !tab.page && tab.key === requestedTabKey && (tab.extensionId === null || tab.extensionId === id))
        if (requested) {
          requested.extensionId = id
          activeKey = requested.key
        } else if (slot.extensionId === null && !slot.page) slot.extensionId = id
        else if (slot.extensionId !== id || slot.page) {
          // External activations (Overview, agent) may not overwrite the
          // active tab: its mounted view may still be running offscreen.
          const existing = tabs.find(tab => tab.extensionId === id)
          if (existing) activeKey = existing.key
          else {
            const next = { key: nextKey++, extensionId: id }
            tabs.push(next)
            activeKey = next.key
          }
        }
      } else if (activeTab().extensionId !== null || activeTab().page) {
        const vacant = tabs.find(tab => tab.extensionId === null && !tab.page)
        if (vacant) activeKey = vacant.key
        else {
          const slot = { key: nextKey++, extensionId: null }
          tabs.push(slot)
          activeKey = slot.key
        }
      }
      if (historyTarget === id) historyTarget = undefined
      else if (history[historyIndex] !== id) {
        history.splice(historyIndex + 1)
        history.push(id)
        historyIndex = history.length - 1
        historyTarget = undefined
      }
      back.disabled = historyIndex === 0
      forward.disabled = historyIndex === history.length - 1
      renderTabs()
    },
  }
}
