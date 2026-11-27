import type { OverviewContribution, OverviewSummary } from "@hh/desktop-protocol/types"
import { extensionIcon } from "./extension_icon.shared_leaf.js"
import { createElement, List, ChevronRight } from "lucide"
import type { HostLanguage, HostLanguageOwner } from "./language_owner.contract.js"
import type { HostOverlayHandle, HostOverlayStack } from "./host_overlay_stack.contract.js"

/** Overview header/chrome wording has exactly one consumer: this panel.
 * Keep these labels with their owning renderer, not in another leaf module. */
const overviewStrings = {
  vi: {
    title: "Tổng quan",
    catalog: "Tiện ích mở rộng",
    pending: "Chưa sẵn sàng — nhấn để mở",
    empty: "Chưa có tiện ích cung cấp Tổng quan.",
  },
  en: {
    title: "Overview",
    catalog: "Extensions",
    pending: "Not ready — click to open",
    empty: "No extensions provide an Overview.",
  },
} as const
const overviewText = (locale: HostLanguage) => overviewStrings[locale]

/** The Overview receives only the catalog fields it renders, not the catalog
 * store or its publication/install API. Full ExtensionEntry[] is assignable. */
type OverviewEntry = {
  id: string
  installed: boolean
  icon: string
  iconUrl?: string
  overview?: OverviewContribution
}

/** Read-only UI subscription port. Parking, registration, script ownership and
 * webview lifecycle remain exclusively with ViewContributionOwner. */
type OverviewViews = {
  overviewSummary(id: string): OverviewSummary | undefined
  subscribeOverview(listener: () => void): () => void
}

/** Presentation only. Repository identity and summary updates come exclusively
 * from the mounted extension. No polling, activation, or lifecycle registration. */
export function createOverviewPanel(options: {
  views: OverviewViews
  openExtension(id: string): Promise<void>
  openCatalog(): void
  report(cause: unknown): void
  refreshSummaries?(): void
  language: HostLanguageOwner
  /** Optional in standalone fixtures; always supplied by the real Host. */
  overlay?: { stack: HostOverlayStack; layer: number }
  /** Native chat renders above Host DOM. Mirror only the presentation while
   * this original Host-owned panel retains all business actions and state. */
  onPresentationChange?: (snapshot: { visible: boolean; html: string; title: string }) => void
  error(operation: string, message: string, data?: unknown[]): unknown
}) {
  const { error } = options
  let entries: OverviewEntry[] = []
  let anchor: HTMLElement | null = null
  let chat: HTMLElement | null = null
  const button = document.createElement("button")
  button.type = "button"
  button.id = "hh-overview-toggle"
  // Same action styling as the adjacent Right Panel button.
  button.className = "chat-header__right-panel hh-overview-toggle"
  button.title = ""
  button.setAttribute("aria-label", "")
  button.setAttribute("aria-expanded", "false")
  button.setAttribute("aria-pressed", "false")
  button.setAttribute("aria-controls", "hh-overview-panel")
  const iconHolder = document.createElement("span")
  iconHolder.className = "chat-header__layout-icon"
  const icon = createElement(List, { width: 17, height: 17,
    "stroke-width": 1.8, "aria-hidden": "true", "data-lucide": "list" })
  iconHolder.append(icon)
  button.append(iconHolder)
  const panel = document.createElement("section")
  panel.id = "hh-overview-panel"
  panel.className = "hh-overview-panel"
  panel.setAttribute("aria-label", "")
  panel.hidden = true
  const header = document.createElement("header")
  header.textContent = ""
  const content = document.createElement("div")
  content.className = "hh-overview-items"
  const catalog = document.createElement("button")
  catalog.type = "button"; catalog.className = "hh-overview-row"
  catalog.dataset.hhOverviewAction = "catalog"
  const catalogLabel = document.createElement("span")
  catalog.append(extensionIcon("extensions"), catalogLabel)
  const arrow = createElement(ChevronRight, { width: 20, height: 20,
    "stroke-width": 2.2, "aria-hidden": "true" })
  arrow.classList.add("hh-overview-chevron")
  catalog.append(arrow)
  const notice = document.createElement("div")
  notice.className = "hh-overview-notice"; notice.setAttribute("role", "status")
  panel.append(header, content, catalog, notice)
  let overlayHandle: HostOverlayHandle | null = null
  const getPresentation = () => ({
    visible: !panel.hidden,
    html: !panel.hidden ? panel.outerHTML : "",
    title: button.title,
  })
  const publish = () => options.onPresentationChange?.(getPresentation())
  const setOpen = (open: boolean) => {
    if (open) overlayHandle?.activate()
    else overlayHandle?.deactivate()
    // The Host's registered reserve property and the popup's compositor
    // opacity/translation transition in sync. Do not unmount during fade-out.
    panel.hidden = !open
    button.setAttribute("aria-expanded", String(open))
    button.setAttribute("aria-pressed", String(open))
    if (chat) chat.dataset.hostOverviewOpen = String(open)
    publish()
    if (open) options.refreshSummaries?.()
  }
  overlayHandle = options.overlay?.stack.register({
    id: "host:overview", layer: options.overlay.layer,
    onDismiss(reason) {
      setOpen(false)
      if (reason === "escape" && button.isConnected) button.focus()
    },
  }) ?? null
  const render = () => {
    const locale = options.language.current()
    const copy = overviewText(locale)
    button.title = copy.title
    button.setAttribute("aria-label", copy.title)
    panel.setAttribute("aria-label", copy.title)
    header.textContent = copy.title
    catalogLabel.textContent = copy.catalog
    const focusedId = content.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.extensionId : undefined
    content.replaceChildren()
    const installed = entries.filter(entry => entry.installed && entry.overview)
    for (const entry of installed) {
      const spec = entry.overview!
      const summary = options.views.overviewSummary(entry.id)
      const row = document.createElement("button")
      row.type = "button"; row.className = "hh-overview-row"
      row.dataset.extensionId = entry.id
      row.dataset.hhOverviewAction = "extension:" + entry.id
      row.append(spec.icon === "extension"
        ? extensionIcon(entry.icon, entry.iconUrl)
        : extensionIcon(spec.icon))
      const label = document.createElement("span"); label.textContent = spec.labels?.[locale] ?? spec.label
      row.append(label)
      // An action-only contribution need not publish a text status. Git's
      // diff contribution still shows its normal pending/ready/error status.
      if (summary || spec.summary === "diff") {
        const value = document.createElement("span"); value.className = "hh-overview-summary"
        if (summary?.state === "ready" && summary.kind === "diff") {
          const add = document.createElement("span"); add.className = "hh-overview-add"
          add.textContent = `+${summary.additions.toLocaleString("en-US")}`
          const remove = document.createElement("span"); remove.className = "hh-overview-delete"
          remove.textContent = `-${summary.deletions.toLocaleString("en-US")}`
          value.append(add, document.createTextNode(" "), remove)
          row.title = summary.detail ?? label.textContent
        } else {
          value.textContent = !summary ? copy.pending : summary.state === "ready"
            ? summary.localizations?.[locale] ?? summary.text
            : summary.localizations?.[locale] ?? summary.message
          row.title = value.textContent
        }
        row.append(value)
      } else row.title = label.textContent ?? ""
      row.addEventListener("click", () => {
        void options.openExtension(spec.target).catch(options.report)
      })
      content.append(row)
      if (entry.id === focusedId && !panel.hidden) row.focus()
    }
    notice.textContent = installed.length ? "" : copy.empty
    notice.hidden = installed.length > 0
    publish()
  }
  const stop = options.views.subscribeOverview(render)
  const stopLanguage = options.language.subscribe(render)
  button.addEventListener("click", () => setOpen(panel.hidden === true))
  catalog.addEventListener("click", () => options.openCatalog())
  render()
  return {
    getPresentation,
    attachHeader(element: HTMLElement) {
      element.append(button)
      return () => { if (button.parentElement === element) button.remove() }
    },
    dispatchAction(action: string) {
      if (action === "toggle") { setOpen(panel.hidden === true); return }
      if (action === "dismiss") { setOpen(false); return }
      if (!panel.hidden) {
        if (action === "catalog") { catalog.click(); return }
        for (const row of content.querySelectorAll<HTMLButtonElement>("button[data-hh-overview-action]")) {
          if (row.dataset.hhOverviewAction === action) { row.click(); return }
        }
      }
      throw error("overview_action", "Invalid or unavailable Overview action", [{ action }])
    },
    setEntries(next: OverviewEntry[]) { entries = next; render() },
    attach(slotId: string) {
      const slot = document.getElementById(slotId)
      if (!slot || !slot.hasAttribute("data-host-overview-anchor"))
        throw error("overview_anchor", "Workspace Overview anchor is missing", [{ slotId }])
      const workspace = document.getElementById("hh-host-workspace")
      const target = slot.closest<HTMLElement>(".hh-chat-container")
      if (!workspace || !workspace.contains(slot) || !target)
        throw error("overview_anchor", "Host workspace outlet does not own the Overview anchor", [{ slotId }])
      // A conversation switch replaces ChatContainer, not the Host popup.
      // Reattaching an already-open Overview must use its settled layout
      // immediately, instead of animating a second opening from 0px.
      const wasOpen = !panel.hidden
      if (wasOpen) target.dataset.hostOverviewRestoring = "true"
      chat = target
      chat.append(panel)
      anchor = slot; slot.append(button)
      setOpen(wasOpen)
      if (wasOpen) {
        // Commit the restored geometry with transitions disabled before
        // re-enabling them for the next explicit toggle.
        void panel.getBoundingClientRect()
        requestAnimationFrame(() => {
          if (chat === target) delete target.dataset.hostOverviewRestoring
        })
      }
      return () => { if (anchor === slot) {
        delete target.dataset.hostOverviewRestoring
        delete target.dataset.hostOverviewOpen
        button.remove(); panel.remove(); anchor = null; chat = null
      } }
    },
    dispose() {
      setOpen(false)
      stop(); stopLanguage(); overlayHandle?.destroy(); button.remove(); panel.remove(); chat = null
    },
  }
}
