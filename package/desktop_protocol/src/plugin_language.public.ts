import type { DisplayLanguage } from "./protocol.contract.js";

/** Language pack is supplied by the PLUGIN, never by the Host. Keys identify
 * presentation labels only; model text, tool arguments and results are not
 * rewritten. Panels with existing DOM can opt into exact-label localization.
 */
export function createPluginLanguage(packs: {
  vi: Record<string, string>; en: Record<string, string>
}) {
  let locale: DisplayLanguage = "vi"
  const roots = new Set<Element>()
  const observers = new Map<Element, MutationObserver>()
  const keys = new Map<string, string>()
  for (const [key, vi] of Object.entries(packs.vi)) {
    if (typeof vi !== "string" || typeof packs.en[key] !== "string") continue
    keys.set(vi, key)
    keys.set(packs.en[key]!, key)
  }
  const localize = (raw: string): string => {
    const key = keys.get(raw)
    return key ? (packs[locale][key] ?? raw) : raw
  }
  const updateText = (text: Text) => {
    const parent = text.parentElement
    if (!parent || parent.closest("pre,code,script,style,textarea,[contenteditable=true],[data-no-i18n]")) return
    const value = text.data
    if (!keys.has(value)) return
    const translated = localize(value)
    if (text.data !== translated) text.data = translated
  }
  const updateElement = (element: Element) => {
    if (element.closest("[data-no-i18n]")) return
    const attrs = ["title", "aria-label", "placeholder"] as const
    for (const attr of attrs) {
      const current = element.getAttribute(attr)
      if (current === null) continue
      if (!keys.has(current)) continue
      const translated = localize(current)
      if (current !== translated) element.setAttribute(attr, translated)
    }
  }
  const apply = (node: Node) => {
    if (node.nodeType === 3) { updateText(node as Text); return }
    if (node.nodeType !== 1) return
    const element = node as Element
    updateElement(element)
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      if (walker.currentNode.nodeType === 3) updateText(walker.currentNode as Text)
      else updateElement(walker.currentNode as Element)
    }
  }
  return {
    language: {
      setLocale(next: DisplayLanguage) {
        if (next !== "vi" && next !== "en") throw Error("Unsupported plugin locale")
        locale = next
        for (const root of roots) apply(root)
      },
    },
    current: () => locale,
    translate(key: string): string { return packs[locale][key] ?? packs.vi[key] ?? key },
    attach(root: Element): () => void {
      roots.add(root)
      apply(root)
      // Source-level panel fixtures run against a minimal DOM without an
      // observer. Production Chromium always supplies MutationObserver.
      if (typeof MutationObserver === "undefined") return () => { roots.delete(root) }
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type === "characterData") apply(record.target)
          else if (record.type === "attributes") apply(record.target)
          else for (const node of record.addedNodes) apply(node)
        }
      })
      observer.observe(root, { subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ["title", "aria-label", "placeholder"] })
      observers.set(root, observer)
      return () => { observer.disconnect(); observers.delete(root); roots.delete(root) }
    },
  }
}
