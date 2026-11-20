import type { HostOverlayDismissReason, HostOverlayRegistration, HostOverlayHandle,
  HostOverlayStack, HostOverlayKeyboardTarget } from "./host_overlay_stack.contract.js"

/** The Host alone decides layer priority. Presentation/extension code can only
 * register through an explicitly injected Host port, never through a plugin
 * singleton or a second renderer-level Escape listener. */
export const HOST_OVERLAY_LAYER = {
  rightPanel: 30,
  overview: 60,
  catalogMenu: 70,
  tabSearchHistory: 80,
} as const

type Entry = HostOverlayRegistration & { active: boolean; order: number }

/** One independent stack per Host renderer; matches md_ai's ordered Escape
 * semantics, with child deactivation for panels that own nested popovers. */
export function createHostOverlayStack(target: HostOverlayKeyboardTarget,
  onChange?: (topLayer: number | null) => void): HostOverlayStack {
  const entries = new Map<string, Entry>()
  let order = 0
  let listening = false
  let disposed = false

  const topmost = (): Entry | null => {
    let best: Entry | null = null
    for (const entry of entries.values()) {
      if (!entry.active) continue
      if (!best || entry.layer > best.layer ||
        (entry.layer === best.layer && entry.order > best.order)) best = entry
    }
    return best
  }
  const changed = () => onChange?.(topmost()?.layer ?? null)
  const dismiss = (entry: Entry, reason: HostOverlayDismissReason): void => {
    if (!entry.active) return
    entry.active = false
    // Owned menus cannot survive their parent panel closing. Notify each
    // child through its existing close path, preserving cleanup/focus policy.
    for (const child of [...entries.values()])
      if (child.parentId === entry.id) dismiss(child, "superseded")
    entry.onDismiss(reason)
    changed()
  }
  const dismissTopmost = (reason: HostOverlayDismissReason = "escape"): boolean => {
    const entry = topmost()
    if (!entry) return false
    dismiss(entry, reason)
    return true
  }
  const keydown: EventListener = event => {
    const key = event as KeyboardEvent
    if (key.key !== "Escape" || key.defaultPrevented) return
    const entry = topmost()
    if (!entry || entry.acceptEscape?.(key) === false) return
    dismiss(entry, "escape")
    key.preventDefault()
    key.stopImmediatePropagation()
  }
  const sync = () => {
    const next = !disposed && entries.size > 0
    if (next === listening) return
    listening = next
    if (next) target.addEventListener("keydown", keydown, true)
    else target.removeEventListener("keydown", keydown, true)
  }
  return {
    register(registration): HostOverlayHandle {
      if (disposed) throw new Error("Host overlay stack was destroyed")
      if (!registration.id || !Number.isFinite(registration.layer) ||
        entries.has(registration.id))
        throw new Error("Invalid or duplicate Host overlay: " + registration.id)
      if (registration.parentId && !entries.has(registration.parentId))
        throw new Error("Host overlay parent is not registered: " + registration.parentId)
      const entry: Entry = { ...registration, active: false, order: 0 }
      let destroyed = false
      entries.set(entry.id, entry)
      sync()
      const active = () => !destroyed && !disposed && entries.get(entry.id) === entry
      return {
        activate() {
          if (!active()) return
          if (entry.parentId && !entries.get(entry.parentId)?.active) return
          if (entry.group && !entry.active) {
            const peers = [...entries.values()].filter(candidate => candidate !== entry &&
              candidate.active && candidate.group === entry.group)
            for (const peer of peers) dismiss(peer, "superseded")
          }
          entry.active = true
          entry.order = ++order
          changed()
        },
        deactivate() {
          if (!active()) return
          entry.active = false
          for (const child of [...entries.values()])
            if (child.parentId === entry.id) dismiss(child, "superseded")
          changed()
        },
        destroy() {
          if (!active()) return
          entry.active = false
          destroyed = true
          for (const child of [...entries.values()])
            if (child.parentId === entry.id) dismiss(child, "superseded")
          entries.delete(entry.id)
          sync()
          changed()
        },
        isActive: () => active() && entry.active,
        isTopmost: () => active() && topmost() === entry,
      }
    },
    dismissTopmost,
    destroy() {
      if (disposed) return
      disposed = true
      entries.clear()
      sync()
      changed()
    },
  }
}
