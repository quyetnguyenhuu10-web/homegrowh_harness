import { createViewContributionOwner } from "./view_contributions.owner.js"
import type { ExtensionEntry } from "./extension_catalog.owner.js"

type Command = { method: "list" } | { method: "install" | "uninstall" | "close"; extensionId: string } |
  { method: "clear"; extensionId: string; revision: number } |
  { method: "activate_retained"; extensionId: string; revision: number } |
  { method: "open"; extensionId: string; conversationId: string; revision: number } |
  { method: "reuse"; extensionId: string; conversationId: string } |
  { method: "refresh_models"; extensionId: string }
type Response = { value: unknown; error: null } | { value: null; error: { message: string } }
type Opened = { extensionId: string; reused: boolean; assetUrl?: string; script?: string; style?: string }

// OpenAI / ChatGPT knot mark (Simple Icons vector, CC0, 24x24).
// https://github.com/simple-icons/simple-icons
const openaiMarkPath = "M22.282 9.821a6 6 0 0 0-.516-4.91 6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9 6.05 6.05 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206 6 6 0 0 0 3.997-2.9 6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023-.141-.085-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z"

// Codex command-glyph mark, 24px brand vector (Codex logomark).
const codexMarkPath = "M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"

const svg = (icon: string): SVGSVGElement => {
  const element = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  element.classList.add("icon")
  element.setAttribute("viewBox", icon === "extensions" ? "0 0 16 16" : "0 0 24 24")
  element.setAttribute("aria-hidden", "true")
  if (icon !== "extensions" && icon !== "openai" && icon !== "codex") {
    element.style.fill = "none"
    element.style.stroke = "currentColor"
    element.style.strokeWidth = "1.7"
  } else if (icon === "openai" || icon === "codex") {
    // SVG defaults to black fill; match GitHub's inherited light icon color
    // in both the catalog tile and the extension action rail.
    element.style.fill = "currentColor"
  }
  // Git icon matches the existing demo's #i-git symbol exactly:
  // three circular nodes and its connecting branch, not a custom dot-path.
  if (icon === "git") {
    for (const [cx, cy] of [[6, 4], [6, 20], [18, 7]]) {
      const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle")
      circle.setAttribute("cx", String(cx))
      circle.setAttribute("cy", String(cy))
      circle.setAttribute("r", "2")
      element.append(circle)
    }
  }
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
  path.setAttribute("d", icon === "codex" ? codexMarkPath : icon === "openai" ? openaiMarkPath : icon === "extensions"
    ? "M15 4.95703C15 4.58711 14.8563 4.24054 14.5949 3.97992L12.0096 1.39234C11.4879 0.86922 10.5788 0.86922 10.0571 1.39234L8 3.45119V3.32321C8 2.55068 7.37187 1.922 6.6 1.922H2.4C1.62813 1.922 1 2.55068 1 3.32321V13.5988C1 14.3713 1.62813 15 2.4 15H12.6667C13.4385 15 14.0667 14.3713 14.0667 13.5988V9.39514C14.0667 8.62261 13.4385 7.99393 12.6667 7.99393H12.5379L14.5949 5.93508C14.8553 5.67445 15 5.32602 15 4.95703ZM2.4 2.85521H6.6C6.85667 2.85521 7.06667 3.06446 7.06667 3.32228V7.99299H1.93333V3.32228C1.93333 3.06446 2.14333 2.85521 2.4 2.85521ZM1.93333 13.5979V8.92714H7.06667V14.0649H2.4C2.14333 14.0649 1.93333 13.8547 1.93333 13.5979ZM13.1333 9.39421V13.5979C13.1333 13.8547 12.9233 14.0649 12.6667 14.0649H8V8.92714H12.6667C12.9233 8.92714 13.1333 9.13638 13.1333 9.39421ZM8 7.99299V6.46287L9.5288 7.99299H8ZM13.9351 5.2737L11.3488 7.86221C11.1789 8.03223 10.8859 8.03223 10.716 7.86221L8.12973 5.2737C8.0448 5.18963 7.99813 5.07753 7.99813 4.95796C7.99813 4.83839 8.0448 4.7263 8.12973 4.64129L10.716 2.05278C10.8009 1.96777 10.9129 1.92106 11.0324 1.92106C11.1519 1.92106 11.2639 1.96777 11.3488 2.05278L13.9351 4.64129C14.02 4.72536 14.0667 4.83746 14.0667 4.95703C14.0667 5.0766 14.02 5.1887 13.9351 5.2737Z"
    : icon === "chevron" ? "m6 9 6 6 6-6"
    : icon === "refresh" ? "M20 11a8 8 0 1 0-2.35 5.65M20 4v7h-7"
    : icon === "git"
    ? "M6 6v12M6 11h7a5 5 0 0 0 5-5"
    : "M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM13 13h8v8h-8z")
  element.append(path)
  return element
}
const node = <T extends keyof HTMLElementTagNameMap>(tag: T, css?: string): HTMLElementTagNameMap[T] => {
  const element = document.createElement(tag)
  if (css) element.className = css
  return element
}

/** Demo Extensions catalogue adapted to the production Host-owned outlet.
 * The catalog never invokes plugin UI imports; it only requests the declared
 * provider and mounts its independently supplied entry on activation.
 */
export function createExtensionWorkspace(
  execute: (request: Command) => Promise<Response>,
  contributions: ReturnType<typeof createViewContributionOwner>,
) {
  const content = document.getElementById("hh-extension-content")!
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
  refresh.append(svg("refresh"))
  const more = node("div", "extension-header-more")
  const moreButton = node("button", "extension-icon-button")
  moreButton.type = "button"; moreButton.textContent = "⋯"
  moreButton.title = "Tuỳ chọn"; moreButton.setAttribute("aria-expanded", "false")
  const moreMenu = node("div", "extension-more-menu")
  moreMenu.hidden = true
  const expand = (opened: boolean) => {
    for (const group of groups) {
      group.items.dataset.expanded = String(opened)
      group.items.inert = !opened
      group.toggle.setAttribute("aria-expanded", String(opened))
    }
    moreMenu.hidden = true
    moreButton.setAttribute("aria-expanded", "false")
  }
  for (const [name, expanded] of [["Mở rộng tất cả", true], ["Thu gọn tất cả", false]] as const) {
    const button = node("button")
    button.type = "button"; button.textContent = name
    button.addEventListener("click", () => expand(expanded))
    moreMenu.append(button)
  }
  moreButton.addEventListener("click", () => {
    moreMenu.hidden = !moreMenu.hidden
    moreButton.setAttribute("aria-expanded", String(!moreMenu.hidden))
  })
  more.append(moreButton, moreMenu)
  headerActions.append(refresh, more)
  header.append(heading, headerActions)
  const searchRow = node("div", "extension-search-row")
  const search = node("input")
  search.type = "search"; search.placeholder = "Tìm kiếm tiện ích mở rộng"
  search.setAttribute("aria-label", "Tìm kiếm tiện ích mở rộng")
  searchRow.append(search)
  const body = node("div", "extension-catalog-body")
  const error = node("p", "extension-catalog-error")
  error.hidden = true
  const groups = (["installed", "recommended"] as const).map(kind => {
    const section = node("section", "extension-group")
    const toggle = node("button", "extension-group-heading")
    toggle.type = "button"; toggle.setAttribute("aria-expanded", "true")
    const chevron = svg("chevron")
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
  catalog.append(header, searchRow, error, body)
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
  catalogButton.append(svg("extensions"))
  const divider = node("div", "extension-rail-divider")
  const actions = node("div", "extension-rail-items")
  rail.append(catalogButton, divider, actions)
  let entries: ExtensionEntry[] = []
  let conversationId: string | null = null
  let active: string | null = null
  let desired: string | null = null
  let catalogChosen = false
  // Closing the pane must not expose the extension installation store.
  let catalogSuppressed = false
  let pending: Promise<void> = Promise.resolve()
  let switchRevision = 0
  let conversationRevision = 0
  let collapseCleanup: ReturnType<typeof setTimeout> | null = null
  let collapseCleanupRevision = 0
  const cancelCollapseCleanup = () => {
    ++collapseCleanupRevision
    if (collapseCleanup !== null) clearTimeout(collapseCleanup)
    collapseCleanup = null
  }
  const cleanupAfterCollapse = (extensionId: string | null) => {
    cancelCollapseCleanup()
    if (!extensionId || contributions.switchLifecycle() === "retain") return
    const token = collapseCleanupRevision
    // First let the Host finish its 280ms panel-close animation. Disposing
    // embedded views may run synchronous extension code: never do it in the
    // click/collapse path or during the closing animation.
    collapseCleanup = setTimeout(() => {
      collapseCleanup = null
      if (token !== collapseCleanupRevision || desired !== null) return
      try { contributions.clear() } catch (cause) { report(cause) }
      // The Host invalidates earlier opens and closes the backend separately.
      // Neither its IPC roundtrip nor plugin teardown may hold up the panel.
      void request({ method: "clear", extensionId, revision: switchRevision }).catch(report)
    }, window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 32 : 320)
  }
  const beginLoading = (id: string): HTMLElement => {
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
    const body = node("div", "extension-loading__body")
    const mark = node("div", "extension-loading__mark")
    mark.append(svg("extensions"))
    const title = node("div", "extension-loading__title")
    title.textContent = entry?.name ?? id
    const description = node("div", "extension-loading__description")
    description.textContent = "Đang chuyển tiện ích…"
    const lines = node("div", "extension-loading__lines")
    for (let index = 0; index < 3; index++) lines.append(node("div", "extension-loading__line"))
    body.append(mark, title, description, lines)
    next.append(body)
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
      if (coveringAnimation !== animation) return
      // The underlying element already has opacity:1 and no transform.
      // Dropping the completed fill is seamless and leaves no Host state.
      coveringAnimation = null
      animation.cancel()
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
    // Retained extensions hand their mounted DOM to an offscreen Host slot.
    // Other extensions are disposed normally when changing the active panel.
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
  const select = (id: string | null) => {
    const previouslyActive = active !== null
    active = id
    if (id !== null) catalogChosen = false
    catalog.hidden = id !== null || catalogSuppressed
    view.hidden = id === null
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
    error.hidden = false
    error.textContent = cause instanceof Error ? cause.message :
      typeof cause === "object" && cause !== null ? JSON.stringify(cause, null, 2) : String(cause)
  }
  const showCatalog = (chosen = false, suppress = false) => {
    ++switchRevision
    catalogChosen = chosen
    catalogSuppressed = suppress
    coveringAnimation?.cancel()
    coveringAnimation = null
    coveringPanel?.remove()
    coveringPanel = null
    select(null)
    view.inert = true
    error.hidden = true
  }
  const activateRetained = (id: string, strict = false) => {
    const revision = ++switchRevision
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
        if (switched !== true && !assetUrl) return activate(id, strict)
        if (!contributions.park()) { contributions.clear(); view.remove() }
        const placeholder = node("section", "host-contributed-view")
        placeholder.id = "hh-extension-view"
        content.append(placeholder)
        const restored = contributions.restore(id, placeholder)
        if (!restored) { placeholder.remove(); return activate(id, strict) }
        view = restored
        // Extensions may resolve later actions through the active asset base.
        // Rebinding a parked DOM also restores its own provider URL.
        if (assetUrl) document.body.dataset.extensionApiBase = new URL("./", assetUrl).href
        select(id)
        view.inert = false
        window.dispatchEvent(new Event("hh:extension-open-panel"))
      })
      .catch(cause => {
        if (revision !== switchRevision || desired !== id) return
        desired = null
        showCatalog()
        report(cause)
        if (strict) throw cause
      })
  }
  const render = () => {
    actions.replaceChildren()
    for (const group of groups) { group.items.replaceChildren(); group.count.textContent = "0" }
    const phrase = search.value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    for (const entry of entries) {
      if (entry.installed && entry.view === "right.panel") {
        const action = node("button", "host-contributed-action")
        action.type = "button"; action.dataset.extensionId = entry.id
        action.title = entry.name
        action.setAttribute("aria-label", entry.name)
        action.append(svg(entry.icon))
        action.addEventListener("click", () => {
          cancelCollapseCleanup()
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
              } else if (conversationId) {
                const requestedConversation = conversationId
                const revision = ++switchRevision
                void request({ method: "reuse", extensionId: entry.id, conversationId })
                  .then(reused => {
                    if (revision !== switchRevision || desired !== entry.id ||
                      conversationId !== requestedConversation) return
                    if (reused === true) {
                      select(entry.id)
                      view.inert = false
                      window.dispatchEvent(new Event("hh:extension-open-panel"))
                    } else void activate(entry.id)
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
      if (phrase && !haystack.includes(phrase)) continue
      const group = groups.find(item => item.kind === (entry.installed ? "installed" : "recommended"))!
      group.count.textContent = String(Number(group.count.textContent) + 1)
      const article = node("article", "extension-entry")
      const logo = node("div", "extension-entry-icon")
      logo.append(svg(entry.icon))
      const information = node("div", "extension-entry-information")
      const title = node("div", "extension-entry-title")
      const name = node("span", "extension-name"); name.textContent = entry.name
      const version = node("span", "extension-version"); version.textContent = "v" + entry.version
      title.append(name, version)
      const description = node("p", "extension-entry-description"); description.textContent = entry.description
      const footer = node("div", "extension-entry-footer")
      const button = node("button", "extension-install-button")
      const installError = node("p", "extension-install-error")
      installError.setAttribute("role", "alert"); installError.hidden = true
      button.type = "button"; button.textContent = entry.installed ? "Gỡ cài đặt" : "Cài đặt"
      button.dataset.installed = String(entry.installed)
      button.addEventListener("click", () => {
        if (button.disabled) return
        const installed = entry.installed
        button.disabled = true
        button.setAttribute("aria-busy", "true")
        button.textContent = installed ? "Đang gỡ…" : "Đang cài…"
        installError.hidden = true
        pending = pending.catch(() => undefined).then(async () => {
          const operation = installed ? "uninstall" : "install"
          const next = await request({ method: operation, extensionId: entry.id }) as ExtensionEntry[]
          if (installed && contributions.current() === entry.id) {
            desired = null
            contributions.clear()
            select(null)
          }
          if (installed) contributions.disposeRetained(entry.id)
          entries = next
          render()
        })
        void pending.catch(cause => {
          installError.hidden = false
          installError.textContent = cause instanceof Error ? cause.message
            : typeof cause === "object" && cause !== null && "message" in cause
              ? String(cause.message) : String(cause)
          button.disabled = false
          button.removeAttribute("aria-busy")
          button.textContent = installed ? "Gỡ cài đặt" : "Thử lại"
          report(cause)
        }).finally(() => {
          if (!button.disabled) button.removeAttribute("aria-busy")
        })
      })
      footer.append(button)
      information.append(title, description, footer, installError)
      article.append(logo, information)
      group.items.append(article)
    }
    select(active)
  }
  const activate = (id: string, strict = false, replacing = false) => {
    const revision = ++switchRevision
    const next = beginLoading(id)
    // Begin both operations without awaiting either: old teardown and new
    // backend initialization overlap. The opaque covering panel waits only
    // for the close acknowledgement, NEVER for the open result.
    const clearing = request({ method: "clear", extensionId: id, revision })
    const opening = conversationId
      ? request({ method: "open", extensionId: id, conversationId, revision })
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
          await contributions.mount(id, opened.assetUrl, opened.script, opened.style)
          if (revision !== switchRevision || desired !== id) return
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
    })
    return task
  }
  const setConversation = (id: string) => {
    if (conversationId === id) return
    conversationId = id
    const revision = ++conversationRevision
    const target = desired
    if (!target) return
    const spec = entries.find(item => item.id === target)
    // Git follows the separate Host active-repository buffer; changing chats
    // never drives a Git remount or a backend 'reuse' request.
    if (spec?.capability === "models.register"
      || contributions.current() === target && contributions.switchLifecycle() === "retain") return
    if (contributions.current() !== target || coveringPanel) {
      // A repository-scoped activation is already in flight. Retarget it to
      // the newest conversation rather than mounting the obsolete repository.
      void activate(target)
      return
    }
    // No covering panel, backend close, or UI clear unless the repository
    // really changed. Fence async results against rapid conversation switches.
    void request({ method: "reuse", extensionId: target, conversationId: id })
      .then(reused => {
        if (revision !== conversationRevision || conversationId !== id ||
          desired !== target || active !== target || coveringPanel) return
        if (reused !== true) void activate(target)
      })
      .catch(cause => {
        if (revision === conversationRevision && desired === target) report(cause)
      })
  }
  const refreshCatalog = (strict = false) => {
    pending = pending.catch(() => undefined).then(async () => {
      entries = await request({ method: "list" }) as ExtensionEntry[]
      if (contributions.current() && !entries.some(item =>
        item.id === contributions.current() && item.installed)) {
        desired = null
        contributions.clear()
        select(null)
      }
      for (const entry of entries) if (!entry.installed)
        contributions.disposeRetained(entry.id)
      render()
    }).catch(cause => { report(cause); if (strict) throw cause })
    return pending
  }
  const openInstalled = async (id: string, expectedConversationId?: string) => {
    if (expectedConversationId !== undefined && expectedConversationId !== conversationId)
      throw Error("Extension request targets a conversation different from the active view")
    if (!conversationId) throw Error("No active conversation for extension activation")
    const entry = entries.find(item => item.id === id)
    if (!entry?.installed || entry.view !== "right.panel")
      throw Error("Extension is not installed in the right panel")
    cancelCollapseCleanup()
    desired = id
    if (contributions.current() === id && !coveringPanel && active === id) {
      select(id)
      view.inert = false
      window.dispatchEvent(new Event("hh:extension-open-panel"))
      return
    }
    if (contributions.isRetained(id)) await activateRetained(id, true)
    else await activate(id, true)
    if (active !== id || desired !== id)
      throw Error("Extension activation was superseded before acknowledgement")
  }
  const reloadInstalled = async (id: string) => {
    const entry = entries.find(item => item.id === id)
    if (!entry?.installed) return
    const selected = desired === id || active === id
    contributions.disposeRetained(id)
    if (!selected) {
      if (contributions.current() === id) contributions.clear()
      return
    }
    if (!conversationId) throw Error("No active conversation to reload extension")
    cancelCollapseCleanup()
    desired = id
    await activate(id, true, true)
    if (active !== id || desired !== id)
      throw Error("Extension reload was superseded before acknowledgement")
  }
  refresh.addEventListener("click", () => { void refreshCatalog() })
  search.addEventListener("input", render)
  catalogButton.addEventListener("click", () => {
    cancelCollapseCleanup()
    const closing = catalogChosen && active === null
    desired = null
    showCatalog(!closing, closing)
    window.dispatchEvent(new Event(closing ? "hh:extension-close-panel" : "hh:extension-open-panel"))
  })
  window.addEventListener("hh:extension-expand", cancelCollapseCleanup)
  window.addEventListener("hh:extension-collapse", () => {
    const closingId = contributions.current() ?? desired ?? active
    desired = null
    // Hide in this event turn; teardown is deferred until after the Host's
    // closing motion, and cancelled if the user reopens the extension.
    // Suppress the installation store throughout the panel-close animation.
    showCatalog(false, true)
    cleanupAfterCollapse(closingId)
  })
  void refreshCatalog()
  return { setConversation, showCatalog, refreshCatalog, openInstalled, reloadInstalled }
}
