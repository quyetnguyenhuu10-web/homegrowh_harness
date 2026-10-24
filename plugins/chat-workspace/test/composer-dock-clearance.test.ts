import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { observeComposerDock } from "../../../package/chat-workspace/src/presentation/chat_container/composer_dock.js"

function fixture(run: (state: {
  dock: HTMLDivElement
  emit: (entries: { target: Element; height: number }[]) => void
  observed: Set<Element>
  values: Map<string, string>
  changes: () => number
  reads: () => number
}) => void) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver")
  let callback: ResizeObserverCallback
  const observed = new Set<Element>(), values = new Map<string, string>()
  let reads = 0, changes = 0
  class Observer {
    constructor(next: ResizeObserverCallback) { callback = next }
    observe(target: Element) { observed.add(target) }
    disconnect() { observed.clear() }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: Observer })
  const dock = {
    parentElement: { style: {
      setProperty: (key: string, value: string) => values.set(key, value),
      removeProperty: (key: string) => values.delete(key),
    } },
    getBoundingClientRect() { reads++; return { height: 114 } },
    querySelector() { throw new Error("Overlay DOM must not be consulted for tail clearance") },
  } as unknown as HTMLDivElement
  const layout = observeComposerDock(dock, () => { changes++ })
  try {
    run({ dock, observed, values, changes: () => changes, reads: () => reads,
      emit(entries) {
        callback(entries.map(entry => ({ target: entry.target, borderBoxSize: [{ blockSize: entry.height }] })) as ResizeObserverEntry[], {} as ResizeObserver)
      },
    })
  } finally {
    layout.dispose()
    if (original) Object.defineProperty(globalThis, "ResizeObserver", original)
    else Reflect.deleteProperty(globalThis, "ResizeObserver")
    expect(observed.size).toBe(0)
    expect(values.has("--chat-dock-height")).toBe(false)
  }
}

test("bar space is reserved permanently, not conditional on mounting a session or a tool panel", () => {
  const theme = readFileSync(new URL("../../../package/chat-workspace/src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  expect(theme).toContain("--chat-session-bar-clearance: 40px;")
  expect(theme).toContain("calc(var(--chat-dock-height, 114px) + var(--chat-session-bar-clearance) + 24px)")
  expect(theme).not.toMatch(/:has\([^)]*composer-session-bar[^)]*\)[^{]*\{[^}]*padding/)
  fixture(({ dock, values, observed, changes }) => {
    expect(values.get("--chat-dock-height")).toBe("114px")
    expect([...observed]).toEqual([dock])
    expect(changes()).toBe(1)
  })
})

test("bar mount/resize/removal, Todo, consent and stale entries cannot notify scroll or change padding", () => {
  fixture(({ emit, values, changes, reads }) => {
    const before = changes(), beforeReads = reads()
    for (const height of [54, 80.5, 0, 800]) {
      emit([{ target: {} as Element, height }])
      expect(values.get("--chat-dock-height")).toBe("114px")
      expect(changes()).toBe(before)
      expect(reads()).toBe(beforeReads)
    }
  })
})

test("only a real input dock resize adjusts tail clearance, once, without synchronous layout reads", () => {
  fixture(({ dock, emit, values, changes, reads }) => {
    const before = changes(), beforeReads = reads()
    emit([{ target: dock, height: 180.5 }, { target: {} as Element, height: 800 }])
    expect(values.get("--chat-dock-height")).toBe("181px")
    expect(changes()).toBe(before + 1)
    expect(reads()).toBe(beforeReads)
    emit([{ target: dock, height: 180.5 }])
    expect(changes()).toBe(before + 1)
  })
})
