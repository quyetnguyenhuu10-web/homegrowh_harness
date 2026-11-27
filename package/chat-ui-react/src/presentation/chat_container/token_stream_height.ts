/** The ChatContainer Public owns cross-row scheduling; row measurement is a
 * separate shared primitive consumed independently by Thinking and Reply. */
import type { createTokenStreamHeight, CaptureTokenHeight } from "./token_stream_height.shared_leaf.js"
export { createTokenStreamHeight } from "./token_stream_height.shared_leaf.js"
export type { CaptureTokenHeight } from "./token_stream_height.shared_leaf.js"

/** One mounted ChatContainer owns this read/write phase. Child layout effects
 * enqueue token floors; the commit microtask reads all heights BEFORE writing
 * any floor, avoiding a forced transcript layout between thinking and reply.
 * It runs before paint, with no animation-frame delay to the monotonic floor.
 */
export function createTokenStreamHeightBatch() {
  const pending = new Map<ReturnType<typeof createTokenStreamHeight>, Parameters<CaptureTokenHeight>[1]>()
  let scheduled = false, generation = 0
  const capture: CaptureTokenHeight = (height, token) => {
    pending.set(height, token)
    if (scheduled) return
    scheduled = true
    const current = generation
    queueMicrotask(() => {
      if (current !== generation) return
      scheduled = false
      const owners = [...pending].filter(([owner, frame]) => owner.prepare(frame)).map(([owner]) => owner)
      pending.clear()
      const sizes = owners.map(owner => owner.measure())
      owners.forEach((owner, index) => owner.apply(sizes[index]))
    })
  }
  return { capture, clear() { generation++; scheduled = false; pending.clear() } }
}

/** Geometry-only owner. The spacer has no row identity and never controls
 * scroll position. Each credit needs a live token-frame receipt or an
 * explicitly admitted automatic StatusMessage transition. */
export type CompensationScope = { key: string; sendId: string; live: boolean; rows: ReadonlySet<string> }
type SourceBox = { node: HTMLElement; height: number; width: number }
export type TokenShrinkReceipt = SourceBox & { key: string }
const box = (node: HTMLElement): SourceBox => {
  const { height, width } = node.getBoundingClientRect()
  return { node, height, width }
}

export function createSessionCompensation() {
  let scope: CompensationScope | undefined, inner: HTMLElement | undefined, spacer: HTMLElement | undefined
  let reserve = 0, width = 0, release: Animation | undefined
  let natural = new Map<string, number>()
  let observer: ResizeObserver | undefined, media: MediaQueryList | undefined
  const sources = new Map<HTMLElement, SourceBox>()
  const observed = new Set<HTMLElement>()
  const set = (value: number) => {
    reserve = Math.max(0, value)
    if (spacer && spacer.style.height !== `${reserve}px`) spacer.style.height = `${reserve}px`
  }
  const tail = () => inner ? Array.from(inner.children).filter((node): node is HTMLElement =>
    node instanceof HTMLElement && node.matches(".transcript-row[data-row-id]") && !!scope?.rows.has(node.dataset.rowId!)) : []
  const measure = () => new Map(tail().map(node => [node.dataset.rowId!, node.getBoundingClientRect().height]))
  const inTail = (node: HTMLElement) => tail().some(row => row.contains(node))
  const reconcile = (tokens: readonly TokenShrinkReceipt[] = []) => {
    if (!scope?.live || !inner) return
    const next = measure(), nextWidth = inner.getBoundingClientRect().width
    const resized = Math.abs(nextWidth - width) > .5
    const approved = new Map<string, number>()
    const credit = (node: HTMLElement, amount: number) => {
      const row = tail().find(row => row.contains(node))
      if (row && amount > 0) approved.set(row.dataset.rowId!, (approved.get(row.dataset.rowId!) ?? 0) + amount)
    }
    for (const [node, previous] of sources) {
      if (!node.isConnected || !inTail(node)) { sources.delete(node); continue }
      const current = box(node)
      if (!resized && Math.abs(current.width - previous.width) < .5) credit(node, previous.height - current.height)
      if (node.querySelector(":scope > .execute-reason-children[hidden]")) sources.delete(node)
      else sources.set(node, current)
    }
    for (const token of tokens) if (token.key === scope.key && token.node.isConnected && inTail(token.node)) {
      const current = box(token.node)
      if (!resized && Math.abs(token.width - current.width) < .5) credit(token.node, token.height - current.height)
    }
    // Each row keeps only its last measured geometry, never a high-water.
    // Growth of another row cannot be masked by unrelated shrink. Within a
    // single tool run, net growth offsets simultaneous admitted collapse.
    if (!resized) {
      let adjustment = 0
      for (const [id, height] of next) {
        const delta = height - (natural.get(id) ?? 0)
        adjustment += delta >= 0 ? -delta : Math.min(-delta, approved.get(id) ?? 0)
      }
      set(reserve + adjustment)
    }
    natural = next; width = nextWidth
  }
  const disconnect = () => { observer?.disconnect(); observer = undefined; observed.clear(); sources.clear() }
  const finishRelease = () => { const animation = release; release = undefined; set(0); animation?.cancel() }
  const onMotionChange = () => { if (media?.matches && release) finishRelease() }
  const clear = () => {
    disconnect(); finishRelease(); media?.removeEventListener("change", onMotionChange); media = undefined
    scope = undefined; inner = undefined; spacer = undefined; natural.clear(); width = 0
  }
  const watch = () => {
    if (!inner || !scope?.live || typeof ResizeObserver === "undefined") return
    observer ??= new ResizeObserver(() => { reconcile(); watch() })
    const next = new Set([inner, ...tail(), ...sources.keys()])
    for (const node of observed) if (!next.has(node)) { observer.unobserve(node); observed.delete(node) }
    for (const node of next) if (!observed.has(node)) { observer.observe(node, { box: "border-box" }); observed.add(node) }
  }
  const sync = (next: CompensationScope | undefined, root: HTMLElement | null | undefined,
    target: HTMLElement | null | undefined, tokens?: readonly TokenShrinkReceipt[]) => {
    if (!next || !root || !target) { clear(); return }
    if (scope?.key !== next.key || inner !== root || spacer !== target) {
      clear()
      scope = next; inner = root; spacer = target; set(0)
      natural = measure(); width = root.getBoundingClientRect().width
      media = window.matchMedia("(prefers-reduced-motion: reduce)")
      media.addEventListener("change", onMotionChange)
      watch(); return
    }
    if (!next.live) {
      if (!scope.live) return
      scope = next; disconnect()
      if (!reserve || media?.matches || typeof target.animate !== "function") { set(0); return }
      const from = target.getBoundingClientRect().height
      release = target.animate([{ height: `${from}px` }, { height: "0px" }],
        { duration: 220, easing: "cubic-bezier(.2,.7,.25,1)", fill: "both" })
      release.onfinish = finishRelease
      return
    }
    if (!scope.live) { finishRelease(); scope = next; natural = measure(); width = root.getBoundingClientRect().width; watch(); return }
    scope = next; reconcile(tokens); watch()
  }
  const beginCollapse = (key: string, node: HTMLElement) => {
    if (scope?.key !== key || !scope.live || !inTail(node)) return
    sources.set(node, box(node)); watch()
  }
  const stopCollapse = (node: HTMLElement) => {
    if (!sources.has(node)) return
    reconcile(); sources.delete(node); watch()
  }
  const settleCollapse = (node: HTMLElement) => {
    // Reduced motion commits hidden synchronously in a child-only render.
    // Credit its actual box before paint, not on a later observer delivery.
    if (sources.has(node)) { reconcile(); watch() }
  }
  const beforeTokens = (key: string, ids: ReadonlySet<string>): TokenShrinkReceipt[] => {
    if (scope?.key !== key || !scope.live || !ids.size) return []
    reconcile()
    return tail().filter(node => ids.has(node.dataset.rowId!)
      && (!node.matches(".transcript-row--thinking") || !!node.querySelector(".chat-thinking__content:not([hidden])")))
      .map(node => ({ ...box(node), key }))
  }
  return { sync, clear, beginCollapse, stopCollapse, settleCollapse, beforeTokens }
}
