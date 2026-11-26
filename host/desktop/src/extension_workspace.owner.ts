import { extensionIcon } from "./extension_icon.shared_leaf.js"
export { extensionIcon } from "./extension_icon.shared_leaf.js"
import type { WorkspaceCatalogEntry, WorkspaceContributionViews, WorkspaceCompositionPorts } from "./extension_workspace.contract.js"

type Command = { method: "list" } | { method: "install" | "uninstall" | "close"; extensionId: string } |
  { method: "clear"; extensionId: string; revision: number } |
  { method: "activate_retained"; extensionId: string; revision: number } |
  { method: "open"; extensionId: string; conversationId: string; draftRepositoryPath?: string; revision: number } |
  { method: "reuse"; extensionId: string; conversationId: string; draftRepositoryPath?: string } |
  { method: "refresh_models"; extensionId: string }
type Response = { value: unknown; error: null } | { value: null; error: { message: string } }
type Opened = { extensionId: string; reused: boolean; assetUrl?: string; script?: string; style?: string }

// Icon drawing is isolated from workspace tab/catalog lifecycle.
const node = <T extends keyof HTMLElementTagNameMap>(tag: T, css?: string): HTMLElementTagNameMap[T] => {
  const element = document.createElement(tag)
  if (css) element.className = css
  return element
}

/** Demo Extensions catalogue adapted to the production Host-owned outlet.
 * The catalog never invokes plugin UI imports; it only requests the declared
 * provider and mounts its independently supplied entry on activation.
 */
export function createExtensionWorkspace<Overview extends { label: string }>(
  execute: (request: Command) => Promise<Response>,
  contributions: WorkspaceContributionViews<Overview>,
  copyRaw: (raw: string) => Promise<void>,
  catalogChanged: ((entries: WorkspaceCatalogEntry<Overview>[]) => void) | undefined,
  searchHistory: { list(): Promise<string[]>; remember(query: string): Promise<string[]> } | undefined,
  owners: WorkspaceCompositionPorts<NoInfer<Overview>>,
) {
  const content = document.getElementById("hh-extension-content")!
  const notices = owners.createNotifications(content, copyRaw)
  const rail = document.getElementById("hh-extension-rail")!
  const catalog = node("section", "extension-catalog")
  catalog.id = "hh-extension-catalog"
  const header = node("header", "extension-catalog-header")
  const heading = node("h2")
  heading.textContent = "Tiện Ích Mở Rộng"
  const headerActions = node("div", "extension-header-actions")
  const refresh = node("button", "extension-icon-button")
  refresh.type = "button"; refresh.title = "Làm mới tiện ích"
  refresh.setAttribute("aria-label", "Làm mới tiện ích")
  refresh.append(extensionIcon("refresh"))
  const more = node("div", "extension-header-more")
  const moreButton = node("button", "extension-icon-button")
  moreButton.type = "button"; moreButton.textContent = "⋯"
  moreButton.title = "Tuỳ chọn"; moreButton.setAttribute("aria-expanded", "false")
  const moreMenu = node("div", "extension-more-menu")
  moreMenu.hidden = true
  const setMoreMenuOpen = (open: boolean, returnFocus = false) => {
    if (open) moreOverlay?.activate()
    const visible = open && (!moreOverlay || moreOverlay.isActive())
    moreMenu.hidden = !visible
    moreButton.setAttribute("aria-expanded", String(visible))
    if (!visible) moreOverlay?.deactivate()
    if (!visible && returnFocus && moreButton.isConnected) moreButton.focus()
  }
  const moreOverlay = owners.overlays?.register({
    id: "host:extension-catalog-menu", parentId: "host:right-panel",
    layer: owners.overlayLayers?.catalogMenu ?? 70, group: "host:right-panel-menu",
    onDismiss(reason) { setMoreMenuOpen(false, reason === "escape") },
  })
  const expand = (opened: boolean) => {
    for (const group of groups) {
      group.items.dataset.expanded = String(opened)
      group.items.inert = !opened
      group.toggle.setAttribute("aria-expanded", String(opened))
    }
    setMoreMenuOpen(false)
  }
  for (const [name, expanded] of [["Mở rộng tất cả", true], ["Thu gọn tất cả", false]] as const) {
    const button = node("button")
    button.type = "button"; button.textContent = name
    button.addEventListener("click", () => expand(expanded))
    moreMenu.append(button)
  }
  moreButton.addEventListener("click", () => setMoreMenuOpen(moreMenu.hidden === true))
  more.append(moreButton, moreMenu)
  headerActions.append(refresh, more)
  header.append(heading, headerActions)
  const searchRow = node("div", "extension-search-row")
  const search = node("input")
  search.type = "search"; search.placeholder = "Tìm kiếm tiện ích mở rộng"
  search.setAttribute("aria-label", "Tìm kiếm tiện ích mở rộng")
  searchRow.append(search)
  const body = node("div", "extension-catalog-body")
  const groups = (["installed", "recommended"] as const).map(kind => {
    const section = node("section", "extension-group")
    const toggle = node("button", "extension-group-heading")
    toggle.type = "button"; toggle.setAttribute("aria-expanded", "true")
    const chevron = extensionIcon("chevron")
    chevron.classList.add("extension-group-chevron")
    const title = node("span")
    title.textContent = kind === "installed" ? "Đã Cài Đặt" : "Đề Xuất"
    const count = node("span", "extension-group-count")
    toggle.append(chevron, title, count)
    const items = node("div", "extension-group-items")
    items.dataset.expanded = "true"
    section.append(toggle, items)
    body.append(section)
    toggle.addEventListener("click", () => {
      const opened = items.dataset.expanded !== "true"
      items.dataset.expanded = String(opened)
      items.inert = !opened
      toggle.setAttribute("aria-expanded", String(opened))
    })
    return { kind, items, count, toggle }
  })
  catalog.append(header, searchRow, body)
  let view = document.getElementById("hh-extension-view")!
  content.prepend(catalog)
  view.hidden = true
  let coveringPanel: HTMLElement | null = null
  let coveringAnimation: Animation | null = null
  const catalogButton = node("button", "extension-catalog-toggle")
  catalogButton.type = "button"; catalogButton.title = "Extensions"
  catalogButton.setAttribute("aria-label", "Extensions")
  catalogButton.dataset.active = "false"
  catalogButton.setAttribute("aria-pressed", "false")
  catalogButton.append(extensionIcon("extensions"))
  const divider = node("div", "extension-rail-divider")
  const actions = node("div", "extension-rail-items")
  rail.append(catalogButton, divider, actions)
  let entries: WorkspaceCatalogEntry<Overview>[] = []
  let conversationId: string | null = null
  let draftRepositoryPath: string | undefined
  const hasContext = () => !!conversationId || !!draftRepositoryPath
  const context = () => ({ conversationId: conversationId ?? "", ...(draftRepositoryPath ? { draftRepositoryPath } : {}) })
  let active: string | null = null
  let desired: string | null = null
  let catalogChosen = false
  // Closing the pane must not expose the extension installation store.
  let catalogSuppressed = false
  let pending: Promise<void> = Promise.resolve()
  let switchRevision = 0
  let conversationRevision = 0
  // Only an explicitly conversation-bound open is cancelled by navigation.
  // Ordinary rail/tab actions retain their existing independent lifecycle.
  type ScopedActivation = { id: string; revision: number; mounting: boolean }
  let scopedActivation: ScopedActivation | undefined
  const trackScoped = (id: string, revision: number, scope?: number): ScopedActivation | undefined => {
    if (scope === undefined) return undefined
    const activation = { id, revision, mounting: false }
    scopedActivation = activation
    return activation
  }
  const releaseScoped = (activation?: ScopedActivation) => {
    if (activation && scopedActivation === activation) scopedActivation = undefined
  }
  let startupReady = false
  const tabCommand = (extensionId: string, tabKey: number,
    action: "open" | "activate" | "close", query?: string) => {
    window.dispatchEvent(new CustomEvent("hh:extension-tab-command", {
      detail: { extensionId, tabKey, action, ...(query === undefined ? {} : { query }) },
    }))
  }
  const closedSearchTabs = new Set<number>()
  const openSearch = async (extensionId: string, tabKey: number, action: "open" | "activate",
    query?: string) => {
    if (closedSearchTabs.has(tabKey) || !tabs.isActiveTab(tabKey)) return
    // Independent extension pages are keyed by Host tab, not by one visible
    // contribution. Avoid remounting the entire extension for tab navigation.
    if (contributions.current() === extensionId && !coveringPanel) {
      desired = extensionId
      if (active !== extensionId || view.hidden || view.inert) {
        select(extensionId)
        view.inert = false
        window.dispatchEvent(new Event("hh:extension-open-panel"))
      }
      tabCommand(extensionId, tabKey, action, query)
      return
    }
    await openInstalled(extensionId)
    if (!closedSearchTabs.has(tabKey) && tabs.isActiveTab(tabKey))
      tabCommand(extensionId, tabKey, action, query)
  }
  const tabs = owners.createTabs({
    searchHistory,
    overlays: owners.overlays,
    overlayLayer: owners.overlayLayers?.tabSearchHistory,
    pageActivated() {
      desired = null; active = null; ++switchRevision
      catalogChosen = false; catalogSuppressed = true
      coveringAnimation?.cancel(); coveringPanel?.remove(); coveringPanel = null
      catalog.hidden = true; tabs.home.hidden = true; view.hidden = true
      window.dispatchEvent(new CustomEvent("hh:extension-view-changed", { detail: { active: true } }))
      window.dispatchEvent(new Event("hh:extension-open-panel"))
    },
    onHistoryError: cause => report(cause),
    searchSubmit: (id, key, query) => {
      closedSearchTabs.delete(key)
      void openSearch(id, key, "open", query).catch(cause => {
        if (!closedSearchTabs.has(key)) report(cause)
      })
    },
    searchActivate: (id, key, url) => {
      void openSearch(id, key, "activate", url).catch(cause => {
        if (!closedSearchTabs.has(key)) report(cause)
      })
    },
    searchClose: (id, key) => {
      closedSearchTabs.add(key)
      tabCommand(id, key, "close")
    },
    icon: extensionIcon,
    open: (id, requestedTabKey) => {
      if (id === owners.extensionStoreId) {
        desired = null
        showCatalog(true, false, true)
        tabs.select(id)
        window.dispatchEvent(new Event("hh:extension-open-panel"))
      } else {
        // Bind the exact new Host tab key after asynchronous activation.
        closedSearchTabs.delete(requestedTabKey)
        void openInstalled(id).then(() => {
          if (!tabs.isActiveTab(requestedTabKey) || closedSearchTabs.has(requestedTabKey)) return
          if (contributions.tabModeOf?.(id) === "independent") {
            const browserPage = tabs.activeBrowserPage(id)
            tabCommand(id, requestedTabKey, "activate", browserPage?.url)
          }
        }).catch(report)
      }
    },
    home: () => {
      desired = null
      showCatalog()
      window.dispatchEvent(new Event("hh:extension-open-panel"))
    },
    refresh: () => { void refreshCatalog().catch(report) },
    // Only the tab owner evaluates lifecycle. The contribution supplies its
    // declared mode; the tab owner falls back to the installed catalog.
    lifecycleOf: id => contributions.lifecycleOf(id),
    tabModeOf: id => contributions.tabModeOf?.(id),
    close: id => {
      // The tab owner already authorized this explicit X teardown.
      if (desired === id || active === id) {
        desired = null
        ++switchRevision
        coveringAnimation?.cancel()
        coveringAnimation = null
        coveringPanel?.remove()
        coveringPanel = null
        catalogSuppressed = true
        select(null, false)
        view.inert = true
      }
      if (contributions.current() === id) contributions.clear()
      contributions.disposeRetained(id)
      void request({ method: "close", extensionId: id }).catch(report)
    },
  })
  let warming: Promise<void> | null = null
  const warmed = new Set<string>()
  const beginLoading = (id: string): HTMLElement => {
    tabs.hidePages()
    // Rapid switching must retain the already-visible cover. Replacing it
    // with a new transparent cover would flash the old extension underneath.
    const entry = entries.find(item => item.id === id)
    if (coveringPanel?.isConnected) {
      const title = coveringPanel.querySelector<HTMLElement>(".extension-loading__title")
      if (title) title.textContent = entry?.name ?? id
      return coveringPanel
    }
    // Allocate the NEXT panel above the old one; this SAME element becomes
    // the plugin outlet after clear. Its compositor animation continues across
    // handoff, including when a lightweight extension opens instantly.
    const next = node("section", "host-contributed-view extension-loading")
    next.id = "hh-extension-loading"
    next.dataset.phase = "clearing"
    next.setAttribute("role", "status")
    next.setAttribute("aria-live", "polite")
    next.setAttribute("aria-busy", "true")
    const loadingBody = node("div", "extension-loading__body")
    const mark = node("div", "extension-loading__mark")
    mark.append(extensionIcon("extensions"))
    const title = node("div", "extension-loading__title")
    title.textContent = entry?.name ?? id
    const description = node("div", "extension-loading__description")
    description.textContent = "Đang chuyển tiện ích…"
    const lines = node("div", "extension-loading__lines")
    for (let index = 0; index < 3; index++) lines.append(node("div", "extension-loading__line"))
    loadingBody.append(mark, title, description, lines)
    next.append(loadingBody)
    content.append(next)
    coveringPanel = next
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    const animation = next.animate([
      { opacity: 0 },
      { opacity: 1 },
    ], { duration: reducedMotion ? 0 : 260,
      easing: "cubic-bezier(.22,1,.36,1)", fill: "forwards" })
    coveringAnimation = animation
    void animation.finished.then(() => {
      if (coveringAnimation !== animation) return undefined
      // The underlying element already has opacity:1 and no transform.
      // Dropping the completed fill is seamless and leaves no Host state.
      coveringAnimation = null
      animation.cancel()
      return undefined
    }).catch(() => undefined)
    catalog.hidden = true
    view.inert = true
    window.dispatchEvent(new Event("hh:extension-open-panel"))
    return next
  }
  const releaseCover = (id: string, next: HTMLElement, replacing = false) => {
    // The old backend AND its contribution have finished clearing.
    // Promote the covering element itself to the real extension outlet.
    // From this point onward Host supplies no loading UI or presentation.
    // All mounted extensions move to an offscreen Host slot on navigation.
    // Lifecycle policy is enforced ONLY by the close-tab callback.
    // A rebuilt extension must dispose the previous installed generation,
    // including a durable view. Retaining it here would revive stale code.
    const retained = replacing ? false : contributions.park()
    if (!retained) { contributions.clear(); view.remove() }
    next.replaceChildren()
    next.classList.remove("extension-loading")
    next.removeAttribute("role")
    next.removeAttribute("aria-live")
    next.removeAttribute("aria-busy")
    delete next.dataset.phase
    next.id = "hh-extension-view"
    coveringPanel = null
    view = next
    select(id)
    view.inert = false
  }
  const request = async (message: Command) => {
    const result = await execute(message)
    if (result.error) throw result.error
    return result.value
  }
  const warmRetained = () => {
    // Only the mounted, successfully initialized desktop workspace can start
    // retained extensions. Building or running npm scripts never calls this.
    if (!startupReady || !hasContext() || warming || desired || active ||
      coveringPanel || contributions.current()) return
    const candidates = entries.filter(entry => entry.installed && entry.startup === "retain"
      && !warmed.has(entry.id) && !contributions.isRetained(entry.id))
    if (!candidates.length) return
    const selectedConversation = conversationId
    const selectedDraft = draftRepositoryPath
    const task = (async () => {
      for (const entry of candidates) {
        if (desired || active || coveringPanel || contributions.current() ||
          conversationId !== selectedConversation || draftRepositoryPath !== selectedDraft) return
        const revision = ++switchRevision
        await request({ method: "clear", extensionId: entry.id, revision })
        const opened = await request({ method: "open", extensionId: entry.id,
          conversationId: selectedConversation ?? "", ...(selectedDraft ? { draftRepositoryPath: selectedDraft } : {}), revision }) as Opened
        if (!opened.assetUrl || !opened.script || !opened.style)
          throw Error("Retained extension startup is missing its view assets")
        document.body.dataset.extensionApiBase = new URL("./", opened.assetUrl).href
        await contributions.mount(entry.id, opened.assetUrl, opened.script, opened.style, entry.overview)
        if (contributions.switchLifecycle() !== "retain" || !contributions.park())
          throw Error("Startup extension did not register a retained view")
        // The initial mount is now parked and continues running. Never show
        // or allocate the Right Panel merely to initialize a retained view.
        const placeholder = node("section", "host-contributed-view")
        placeholder.id = "hh-extension-view"
        placeholder.hidden = true
        content.append(placeholder)
        view = placeholder
        await request({ method: "clear", extensionId: entry.id, revision: ++switchRevision })
        warmed.add(entry.id)
      }
    })().catch(cause => {
      if (contributions.current()) contributions.clear()
      report(cause)
    }).finally(() => { if (warming === task) warming = null })
    warming = task
  }
  const select = (id: string | null, syncTabs = true) => {
    const previouslyActive = active !== null
    active = id
    if (id !== null) {
      // Suppression applies only to the inactive Extensions catalogue. After
      // an external/agent activation, the mounted view and selected Host tab
      // must always share the same extension identity.
      catalogChosen = false
      catalogSuppressed = false
    }
    catalog.hidden = id !== null || catalogSuppressed || !catalogChosen
    if (catalog.hidden) setMoreMenuOpen(false)
    tabs.home.hidden = id !== null || catalogSuppressed || catalogChosen
    view.hidden = id === null
    tabs.hidePages()
    if (syncTabs && !catalogSuppressed) {
      if (id !== null) tabs.select(id)
      else if (catalogChosen) tabs.select(owners.extensionStoreId)
      else tabs.select(null)
    }
    // Showing the default catalog is not the same as the user selecting it.
    const catalogSelected = id === null && catalogChosen
    catalogButton.dataset.active = String(catalogSelected)
    catalogButton.setAttribute("aria-pressed", String(catalogSelected))
    for (const item of actions.querySelectorAll<HTMLButtonElement>("button")) {
      const selected = item.dataset.extensionId === id
      item.dataset.active = String(selected)
      item.setAttribute("aria-pressed", String(selected))
    }
    // The Chat Workspace must distinguish a mounted extension from the
    // mere presence of installed entries before reopening the content pane.
    if (previouslyActive !== (id !== null))
      window.dispatchEvent(new CustomEvent("hh:extension-view-changed", {
        detail: { active: id !== null },
      }))
  }
  const report = (cause: unknown) => {
    notices.show(cause)
  }
  const showCatalog = (chosen = false, suppress = false, keepTab = false) => {
    setMoreMenuOpen(false)
    ++switchRevision
    catalogChosen = chosen
    catalogSuppressed = suppress
    coveringAnimation?.cancel()
    coveringAnimation = null
    coveringPanel?.remove()
    coveringPanel = null
    if (keepTab) {
      // Keep the caller's tab identity while switching to the Extensions view.
      // All other Host-owned view visibility rules still run through select.
      catalogSuppressed = true
      select(null)
      catalogSuppressed = suppress
      catalog.hidden = !chosen || suppress
    } else select(null)
    view.inert = true
  }
  const activateRetained = (id: string, strict = false, scope?: number) => {
    const revision = ++switchRevision
    const activation = trackScoped(id, revision, scope)
    // A retained view has already mounted once. Only switch the Host's active
    // authorization/instance pointer; do not clear/open/load its backend or UI.
    // Keep the existing visible frame in place until Host acknowledges.
    // If the user chose this action from the store, hide the store NOW, not
    // after the asynchronous Host acknowledgement.
    catalog.hidden = true
    return request({ method: "activate_retained", extensionId: id, revision })
      .then(switched => {
        if (revision !== switchRevision || desired !== id) return
        const assetUrl = switched && typeof switched === "object" && "assetUrl" in switched
          && typeof switched.assetUrl === "string" ? switched.assetUrl : null
        if (switched !== true && !assetUrl) return activate(id, strict, false, scope)
        if (!contributions.park()) { contributions.clear(); view.remove() }
        const placeholder = node("section", "host-contributed-view")
        placeholder.id = "hh-extension-view"
        content.append(placeholder)
        const restored = contributions.restore(id, placeholder)
        if (!restored) { placeholder.remove(); return activate(id, strict, false, scope) }
        view = restored
        // Extensions may resolve later actions through the active asset base.
        // Rebinding a parked DOM also restores its own provider URL.
        if (assetUrl) document.body.dataset.extensionApiBase = new URL("./", assetUrl).href
        select(id)
        view.inert = false
        window.dispatchEvent(new Event("hh:extension-open-panel"))
        return undefined
      })
      .catch(cause => {
        if (revision !== switchRevision || desired !== id) return
        desired = null
        showCatalog()
        report(cause)
        if (strict) throw cause
      })
      .finally(() => releaseScoped(activation))
  }
  const render = () => {
    catalogChanged?.(entries)
    tabs.update(entries)
    actions.replaceChildren()
    for (const group of groups) { group.items.replaceChildren(); group.count.textContent = "0" }
    const phrase = search.value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    for (const entry of entries) {
      if (entry.installed && entry.view === "right.panel" && !entry.builtIn) {
        const action = node("button", "host-contributed-action")
        action.type = "button"; action.dataset.extensionId = entry.id
        action.title = entry.name
        action.setAttribute("aria-label", entry.name)
        action.append(extensionIcon(entry.icon, entry.iconUrl))
        action.addEventListener("click", () => {
          if (warming) { void warming.then(() => action.isConnected && action.click()); return }
          if (desired === entry.id) {
            // A second click on the same extension closes its content pane.
            desired = null
            showCatalog(false, true)
            window.dispatchEvent(new Event("hh:extension-close-panel"))
          } else {
            desired = entry.id
            if (contributions.current() === entry.id && !coveringPanel) {
              // Hiding a panel does not unmount it. Opening that same
              // extension again must also reuse the view when its scope
              // still matches, rather than tearing down preserved state.
              if (contributions.switchLifecycle() === "retain"
                || entry.capability === "models.register") {
                select(entry.id)
                view.inert = false
                window.dispatchEvent(new Event("hh:extension-open-panel"))
              } else if (hasContext()) {
                const requestedConversation = conversationId
                const requestedDraft = draftRepositoryPath
                const revision = ++switchRevision
                void request({ method: "reuse", extensionId: entry.id, ...context() })
                  .then(reused => {
                    if (revision !== switchRevision || desired !== entry.id ||
                      conversationId !== requestedConversation || draftRepositoryPath !== requestedDraft) return
                    if (reused === true) {
                      select(entry.id)
                      view.inert = false
                      window.dispatchEvent(new Event("hh:extension-open-panel"))
                    } else void activate(entry.id)
                    return undefined
                  })
                  .catch(report)
              } else void activate(entry.id)
            } else if (contributions.isRetained?.(entry.id)) activateRetained(entry.id)
            else void activate(entry.id)
          }
        })
        actions.append(action)
      }
      const haystack = [entry.id, entry.name, entry.description, entry.location]
        .join(" ").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      if (entry.builtIn || phrase && !haystack.includes(phrase)) continue
      const group = groups.find(item => item.kind === (entry.installed ? "installed" : "recommended"))!
      group.count.textContent = String(Number(group.count.textContent) + 1)
      const article = node("article", "extension-entry")
      const logo = node("div", "extension-entry-icon")
      logo.append(extensionIcon(entry.icon, entry.iconUrl))
      const information = node("div", "extension-entry-information")
      const title = node("div", "extension-entry-title")
      const name = node("span", "extension-name"); name.textContent = entry.name
      const version = node("span", "extension-version"); version.textContent = "v" + entry.version
      title.append(name, version)
      const description = node("p", "extension-entry-description"); description.textContent = entry.description
      const footer = node("div", "extension-entry-footer")
      const button = node("button", "extension-install-button")
      button.type = "button"; button.textContent = entry.installed ? "Gỡ cài đặt" : "Cài đặt"
      button.dataset.installed = String(entry.installed)
      button.addEventListener("click", () => {
        if (button.disabled) return
        const installed = entry.installed
        const phase = installed ? "gỡ" : "cài"
        button.disabled = true
        button.setAttribute("aria-busy", "true")
        button.textContent = installed ? "Đang gỡ…" : "Đang cài…"
        const noticeId = notices.showStatus(`Đang ${phase} ${entry.name}…`,
          JSON.stringify({ extensionId: entry.id, phase: "running" }, null, 2),
          "warning", true)
        pending = pending.catch(() => undefined).then(async () => {
          const operation = installed ? "uninstall" : "install"
          if (installed) {
            // Only the Host tab owner tears down views. Extension-specific
            // cleanup belongs to its registered uninstall API.
            if (contributions.current() === entry.id) {
              desired = null
              ++switchRevision
              contributions.clear()
              select(null)
            }
            contributions.disposeRetained(entry.id)
          }
          const outcome = await request({ method: operation, extensionId: entry.id }) as {
            entries: WorkspaceCatalogEntry<Overview>[]; message: string
          }
          entries = outcome.entries
          render()
          notices.clear(noticeId)
          notices.showStatus(outcome.message,
            JSON.stringify({ extensionId: entry.id, phase: "completed" }, null, 2), "success")
          return undefined
        })
        void pending.catch(cause => {
          notices.clear(noticeId)
          button.disabled = false
          button.removeAttribute("aria-busy")
          button.textContent = installed ? "Gỡ cài đặt" : "Thử lại"
          report(cause)
        }).finally(() => {
          if (!button.disabled) button.removeAttribute("aria-busy")
        })
      })
      footer.append(button)
      information.append(title, description, footer)
      article.append(logo, information)
      group.items.append(article)
    }
    if (!tabs.hasActivePage()) select(active)
  }
  const activate = (id: string, strict = false, replacing = false, scope?: number) => {
    const revision = ++switchRevision
    const activation = trackScoped(id, revision, scope)
    const next = beginLoading(id)
    if (activation && (revision !== switchRevision || desired !== id)) {
      releaseScoped(activation)
      return Promise.reject(Error("Extension activation was superseded before acknowledgement"))
    }
    // Begin both operations without awaiting either: old teardown and new
    // backend initialization overlap. The opaque covering panel waits only
    // for the close acknowledgement, NEVER for the open result.
    const clearing = request({ method: "clear", extensionId: id, revision })
    const opening = hasContext()
      ? request({ method: "open", extensionId: id, ...context(), revision })
        .then(value => ({ value: value as Opened, error: null }),
          cause => ({ value: null, error: cause }))
      : Promise.resolve({ value: null, error: Error("Chưa có hội thoại đang mở") })
    const task = (async () => {
      await clearing
      if (revision !== switchRevision || desired !== id) return
      releaseCover(id, next, replacing)
      const prepared = await opening
      if (prepared.error) throw prepared.error
      const opened = prepared.value!
      if (revision !== switchRevision || desired !== id) return
      const restored = opened.reused ? contributions.restore(id, view) : null
      if (restored) view = restored
      if (!restored && (!opened.reused || contributions.current() !== id)) {
        if (!opened.assetUrl || !opened.script || !opened.style)
          throw Error("Extension did not return its UI entry")
        const base = new URL("./", opened.assetUrl).href
        document.body.dataset.extensionApiBase = base
        try {
          if (activation) activation.mounting = true
          await contributions.mount(id, opened.assetUrl, opened.script, opened.style,
            entries.find(entry => entry.id === id)?.overview)
          if (revision !== switchRevision || desired !== id) return
          const browserPage = tabs.activeBrowserPage(id)
          if (browserPage) tabCommand(id, browserPage.key, "activate", browserPage.url)
        }
        catch (cause) {
          if (revision === switchRevision && desired === id) {
            try { await request({ method: "close", extensionId: id }) }
            catch { /* Preserve the original mount failure. */ }
          }
          throw cause
        }
      }
      // Once the prior panel has been cleared and handed over, its UI is
      // entirely the new extension's responsibility. No Host loading state
      // or delayed reveal is tied to this asynchronous mount.
    })().catch(cause => {
      if (revision !== switchRevision || desired !== id) return
      desired = null
      showCatalog()
      report(cause)
      if (strict) throw cause
    }).finally(() => releaseScoped(activation))
    return task
  }
  const setConversation = (id: string, draft?: string) => {
    if (conversationId === id && draftRepositoryPath === draft) return
    conversationId = id
    draftRepositoryPath = id ? undefined : draft
    ++conversationRevision
    const activation = scopedActivation
    if (activation && activation.revision === switchRevision && desired === activation.id) {
      // Invalidate the same revision that guards clear/open/restore. If asset
      // loading has already begun, the existing contribution clear aborts it.
      // Never clear a newer activation or an unrelated retained contribution.
      scopedActivation = undefined
      desired = null
      showCatalog()
      if (activation.mounting && switchRevision === activation.revision + 1 && desired === null) {
        try { contributions.clear() } catch (cause) { report(cause) }
      }
    }
    // Ordinary navigation leaves committed tabs mounted. Only the unfinished
    // conversation-bound activation above is cancelled.
    warmRetained()
  }
  const refreshCatalog = (strict = false) => {
    pending = pending.catch(() => undefined).then(async () => {
      const previousEntries = entries
      entries = await request({ method: "list" }) as WorkspaceCatalogEntry<Overview>[]
      window.dispatchEvent(new Event("hh:extension-catalog-changed"))
      if (contributions.current() && !entries.some(item =>
        item.id === contributions.current() && item.installed)) {
        desired = null
        contributions.clear()
        select(null)
      }
      for (const id of new Set([...previousEntries, ...entries].map(entry => entry.id)))
        if (!entries.some(entry => entry.id === id && entry.installed)) contributions.disposeRetained(id)
      render()
      warmRetained()
      return undefined
    }).catch(cause => { report(cause); if (strict) throw cause })
    return pending
  }
  const openInstalled = async (id: string, expectedConversationId?: string) => {
    const scope = expectedConversationId === undefined ? undefined : conversationRevision
    if (warming) await warming
    if (scope !== undefined && (scope !== conversationRevision || expectedConversationId !== conversationId))
      throw Error("Extension request targets a conversation different from the active view")
    if (!hasContext()) throw Error("No active repository for extension activation")
    const entry = entries.find(item => item.id === id)
    if (!entry?.installed || entry.view !== "right.panel")
      throw Error("Extension is not installed in the right panel")
    desired = id
    if (contributions.current() === id && !coveringPanel) {
      select(id)
      view.inert = false
      window.dispatchEvent(new Event("hh:extension-open-panel"))
      return
    }
    if (contributions.isRetained(id)) await activateRetained(id, true, scope)
    else await activate(id, true, false, scope)
    if (scope !== undefined && scope !== conversationRevision)
      throw Error("Extension request targets a conversation different from the active view")
    if (active !== id || desired !== id)
      throw Error("Extension activation was superseded before acknowledgement")
  }
  const toggleInstalled = async (id: string, expectedConversationId?: string) => {
    if (warming) await warming
    if (expectedConversationId !== undefined && expectedConversationId !== conversationId)
      throw Error("Extension request targets a conversation different from the active view")
    // Same behavior as clicking the extension icon in the Right Panel rail.
    // Do not compare against the Overview's own open state: it is independent.
    if (desired === id) {
      desired = null
      showCatalog(false, true)
      window.dispatchEvent(new Event("hh:extension-close-panel"))
      return
    }
    await openInstalled(id, expectedConversationId)
  }
  const reloadInstalled = async (id: string) => {
    if (warming) await warming
    const entry = entries.find(item => item.id === id)
    if (!entry?.installed) return
    const selected = desired === id || active === id
    contributions.disposeRetained(id)
    if (!selected) {
      if (contributions.current() === id) contributions.clear()
      return
    }
    if (!hasContext()) throw Error("No active repository to reload extension")
    desired = id
    await activate(id, true, true)
    if (active !== id || desired !== id)
      throw Error("Extension reload was superseded before acknowledgement")
  }
  refresh.addEventListener("click", () => { void refreshCatalog() })
  search.addEventListener("input", render)
  const toggleCatalog = () => {
    if (warming) { void warming.then(toggleCatalog); return }
    const closing = catalogChosen && active === null
    desired = null
    showCatalog(!closing, closing)
    window.dispatchEvent(new Event(closing ? "hh:extension-close-panel" : "hh:extension-open-panel"))
  }
  catalogButton.addEventListener("click", toggleCatalog)
  window.addEventListener("hh:extension-expand", () => {
    // The selected tab survives panel collapse. Restore that tab's view
    // (or its vacant Home page) rather than opening a new blank tab.
    tabs.reopen()
  })
  window.addEventListener("hh:extension-collapse", () => {
    desired = null
    // Collapsing the Right Panel is not X. Keep every mounted view running.
    showCatalog(false, true)
  })
  void refreshCatalog()
  return { setConversation, activeExtension: () => active, showCatalog, toggleCatalog, refreshCatalog, openInstalled, toggleInstalled, reloadInstalled,
    openFromOverview(id: string): Promise<void> {
      // Every independent extension owns a keyed page; selecting it from
      // Overview must not toggle off or overwrite the existing active page.
      if (tabs.openNewPage(id)) return Promise.resolve()
      return toggleInstalled(id)
    },
    activateCurrentTab(id: string) {
      if (!contributions.ownsView(id) || contributions.tabModeOf?.(id) !== "independent") return
      const page = tabs.activeExtensionPage(id)
      if (page) tabCommand(id, page.key, "activate", page.url)
    },
    registerPages: tabs.registerPages,
    openPage: tabs.openPage,
    updatePage: tabs.updatePage,
    closePage: tabs.closePage,
    workspaceReady() { startupReady = true; warmRetained() },
    report,
    dispose() { tabs.dispose(); notices.dispose(); moreOverlay?.destroy() } }
}
