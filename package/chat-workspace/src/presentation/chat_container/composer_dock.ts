import { useLayoutEffect, useRef } from "react"

/** Measure only the input dock. The session bar/Todo/approval surfaces are
 * overlays: mounting or resizing them must never change transcript padding or
 * notify the scroll controller. Their clearance is reserved statically in CSS. */
export function observeComposerDock(node: HTMLDivElement, onResize: () => void) {
  const root = node.parentElement
  let published = -1
  const publish = (height: number) => {
    const next = Math.ceil(height)
    if (!root || next === published) return
    published = next
    root.style.setProperty("--chat-dock-height", `${next}px`)
    onResize()
  }
  const observer = new ResizeObserver(entries => {
    for (const entry of entries) {
      if (entry.target !== node) continue
      const box = entry.borderBoxSize[0]
      if (box) publish(box.blockSize)
    }
  })
  observer.observe(node, { box: "border-box" })
  publish(node.getBoundingClientRect().height)
  return {
    dispose() {
      observer.disconnect()
      root?.style.removeProperty("--chat-dock-height")
    },
  }
}

/** The dock never takes height away from the scroll viewport. */
export function useComposerDock(onResize: () => void) {
  const changed = useRef(onResize)
  changed.current = onResize
  const dock = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = dock.current
    if (!node) return undefined
    const measured = observeComposerDock(node, () => changed.current())
    return () => measured.dispose()
  }, [])
  return dock
}
