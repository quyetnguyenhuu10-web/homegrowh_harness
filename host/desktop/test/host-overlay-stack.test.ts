import { expect, test } from "bun:test"
import { createHostOverlayStack, HOST_OVERLAY_LAYER } from "../../renderer/src/host_overlay_stack.owner.js"

function keyboardTarget() {
  const target = new EventTarget()
  let listeners = 0
  const originalAdd = target.addEventListener.bind(target)
  const originalRemove = target.removeEventListener.bind(target)
  return {
    addEventListener(type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) {
      if (type === "keydown") listeners++
      originalAdd(type, listener, options)
    },
    removeEventListener(type: string, listener: EventListener, options?: boolean | EventListenerOptions) {
      if (type === "keydown") listeners--
      originalRemove(type, listener, options)
    },
    escape() {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" })
      target.dispatchEvent(event)
      return event
    },
    otherKey() {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" })
      target.dispatchEvent(event)
      return event
    },
    get listeners() { return listeners },
  }
}

test("Host overlay stack owns one capture listener, highest layer and last activated tie", () => {
  const target = keyboardTarget()
  const stack = createHostOverlayStack(target)
  const seen: string[] = []
  const right = stack.register({ id: "host:right-panel", layer: HOST_OVERLAY_LAYER.rightPanel,
    onDismiss: reason => seen.push("right:" + reason) })
  const a = stack.register({ id: "a", layer: HOST_OVERLAY_LAYER.overview,
    onDismiss: reason => seen.push("a:" + reason) })
  const b = stack.register({ id: "b", layer: HOST_OVERLAY_LAYER.overview,
    onDismiss: reason => seen.push("b:" + reason) })
  expect(target.listeners).toBe(1)
  right.activate(); a.activate(); b.activate()
  expect(b.isTopmost()).toBe(true)
  expect(target.otherKey().defaultPrevented).toBe(false)
  expect(target.escape().defaultPrevented).toBe(true)
  expect(seen).toEqual(["b:escape"])
  expect(a.isTopmost()).toBe(true)
  a.activate()
  expect(a.isTopmost()).toBe(true)
  expect(target.escape().defaultPrevented).toBe(true)
  expect(right.isTopmost()).toBe(true)
  expect(target.escape().defaultPrevented).toBe(true)
  expect(seen).toEqual(["b:escape", "a:escape", "right:escape"])
  expect(target.escape().defaultPrevented).toBe(false)
  right.destroy(); a.destroy(); b.destroy()
  expect(target.listeners).toBe(0)
  stack.destroy()
})

test("Host overlays supersede within groups and deactivate child popovers with parent", () => {
  const target = keyboardTarget()
  const stack = createHostOverlayStack(target)
  const seen: string[] = []
  const parent = stack.register({ id: "host:right-panel", layer: 30,
    onDismiss: reason => seen.push("parent:" + reason) })
  const menu = stack.register({ id: "host:catalog-menu", parentId: "host:right-panel",
    layer: 70, group: "host:menu",
    onDismiss: reason => seen.push("menu:" + reason) })
  const search = stack.register({ id: "host:tab-search", parentId: "host:right-panel",
    layer: 80, group: "host:menu",
    onDismiss: reason => seen.push("search:" + reason) })
  menu.activate()
  expect(menu.isActive()).toBe(false) // A collapsed parent never permits orphaned popups.
  parent.activate()
  menu.activate()
  search.activate()
  expect(menu.isActive()).toBe(false)
  expect(search.isActive()).toBe(true)
  expect(seen).toEqual(["menu:superseded"])
  parent.deactivate()
  expect(search.isActive()).toBe(false)
  expect(seen).toEqual(["menu:superseded", "search:superseded"])
  expect(target.escape().defaultPrevented).toBe(false)
  parent.activate(); menu.activate()
  expect(target.escape().defaultPrevented).toBe(true)
  expect(parent.isActive()).toBe(true)
  expect(seen.at(-1)).toBe("menu:escape")
  parent.destroy()
  expect(parent.isActive()).toBe(false)
  menu.destroy(); search.destroy()
  expect(target.listeners).toBe(0)
  stack.destroy()
})

test("nonmodal Host dock cannot steal Escape from unrelated plugin/editor scope", () => {
  const target = keyboardTarget()
  const stack = createHostOverlayStack(target)
  let withinHostChrome = false
  let dismissed = 0
  const dock = stack.register({ id: "dock", layer: HOST_OVERLAY_LAYER.rightPanel,
    acceptEscape: () => withinHostChrome,
    onDismiss() { dismissed++ },
  })
  dock.activate()
  expect(target.escape().defaultPrevented).toBe(false)
  expect(dock.isActive()).toBe(true)
  expect(dismissed).toBe(0)
  withinHostChrome = true
  expect(target.escape().defaultPrevented).toBe(true)
  expect(dismissed).toBe(1)
  dock.destroy()
  stack.destroy()
  expect(target.listeners).toBe(0)
})

test("destroyed/stale Host overlay handles cannot resurrect or remove reused IDs", () => {
  const target = keyboardTarget()
  const stack = createHostOverlayStack(target)
  const old = stack.register({ id: "overview", layer: 50, onDismiss() {} })
  expect(() => stack.register({ id: "overview", layer: 50, onDismiss() {} })).toThrow()
  old.activate()
  old.destroy()
  const replacement = stack.register({ id: "overview", layer: 50, onDismiss() {} })
  replacement.activate()
  old.activate(); old.deactivate(); old.destroy()
  expect(replacement.isActive()).toBe(true)
  stack.destroy()
  expect(replacement.isActive()).toBe(false)
  expect(target.listeners).toBe(0)
  expect(() => stack.register({ id: "new", layer: 1, onDismiss() {} })).toThrow()
})
