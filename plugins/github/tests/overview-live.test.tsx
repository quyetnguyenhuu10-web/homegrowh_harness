import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import type { OverviewSummary } from "../../../package/desktop_protocol/src/protocol.public.js"
import type { ExplorerClient, GitChangeSet } from "../src/explorer/types.js"

test("Git watcher refresh keeps confirmed Overview counts visible and publishes only actual changes", async () => {
  const dom = new Window({ url: "http://localhost" })
  const prior = { window: globalThis.window, document: globalThis.document,
    navigator: globalThis.navigator, resize: globalThis.ResizeObserver,
    image: globalThis.Image, raf: globalThis.requestAnimationFrame, cancelRaf: globalThis.cancelAnimationFrame,
    act: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT }
  Object.defineProperty(globalThis, "window", { value: dom, configurable: true, writable: true })
  Object.defineProperty(globalThis, "document", { value: dom.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true, writable: true })
  globalThis.Image = dom.Image as unknown as typeof Image
  globalThis.requestAnimationFrame = callback => dom.requestAnimationFrame(callback) as unknown as number
  globalThis.cancelAnimationFrame = id => dom.cancelAnimationFrame(id as unknown as ReturnType<typeof dom.requestAnimationFrame>)
  globalThis.ResizeObserver = class {
    observe() { /* Happy DOM has no layout; tests assert state, not geometry. */ }
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  const container = dom.document.createElement("div")
  dom.document.body.append(container)
  const reactRoot = createRoot(container as unknown as Element)
  try {
    const { GitHubChanges } = await import("../src/review.public.js")
    let notification: ((directory: string | null) => void) | undefined
    let counts = 3
    let requests = 0
    let refsReads = 0
    let branch = "feature"
    const summaries: OverviewSummary[] = []
    const snapshot = (selectedBase?: string): GitChangeSet => ({
      branch, base: selectedBase ?? (branch === "feature" ? "main" : "feature"),
      scope: "branch", files: [],
      additions: selectedBase === "alternate" ? 27 : counts, deletions: 1, countsReady: true,
    })
    const explorer: ExplorerClient = {
      root: async () => ({ path: "C:/repo", name: "repo" }),
      comparisonRefs: async () => {
        refsReads++
        return { branch, defaultRef: branch === "feature" ? "main" : "feature",
          refs: branch === "feature" ? ["main", "alternate"] : ["feature"] }
      },
      commits: async () => [],
      branchDirectory: async path => ({ path, children: [] }),
      readBranchFile: async path => ({ path, kind: "file", content: "" }),
      onDirectoryChanged: callback => { notification = callback; return () => { notification = undefined } },
      changes: async (_scope, selectedBase) => { requests++; return snapshot(selectedBase) },
      loadDirectory: async path => ({ path, children: [] }),
      loadStats: async (path, files) => ({ path, status: "ready" as const, requested: files, changes: [] }),
      releaseDirectory: async () => undefined,
      readChangeDiff: async path => ({ path, kind: "diff", patch: "" }),
      readFileDiff: async path => ({ path, kind: "diff", patch: "" }),
    }
    await act(async () => {
      reactRoot.render(createElement(GitHubChanges, { explorer, onSummary: summary => summaries.push(summary) }))
      await Bun.sleep(80)
    })
    expect(requests).toBe(1)
    expect(summaries.at(-1)).toMatchObject({ state: "ready", kind: "diff", additions: 3, deletions: 1 })
    // Selecting a DIFFERENT comparison ref must publish its own authoritative
    // branch diff, not repeat the previous branch's totals.
    const selectBase = async (name: string) => {
      await act(async () => {
        document.querySelector<HTMLButtonElement>(".github-review-base-pill")?.click()
      })
      const target = [...document.querySelectorAll<HTMLElement>(".github-review-ref-name")]
        .find(item => item.textContent?.trim() === name)?.closest("button")
      expect(target).toBeTruthy()
      await act(async () => { target!.click(); await Bun.sleep(80) })
    }
    await selectBase("alternate")
    expect(summaries.at(-1)).toMatchObject({ state: "ready", kind: "diff", additions: 27 })
    await selectBase("main")
    expect(summaries.at(-1)).toMatchObject({ state: "ready", kind: "diff", additions: 3 })
    const loadingInitially = summaries.filter(summary => summary.state === "loading").length
    expect(loadingInitially).toBeLessThanOrEqual(1)
    const countBeforeNoChange = summaries.length
    await act(async () => { notification?.("C:/repo"); await Bun.sleep(260) })
    expect(requests).toBe(4)
    expect(summaries).toHaveLength(countBeforeNoChange)
    counts = 9
    await act(async () => { notification?.(null); await Bun.sleep(260) })
    expect(requests).toBeGreaterThanOrEqual(5)
    expect(summaries.at(-1)).toMatchObject({ state: "ready", kind: "diff", additions: 9, deletions: 1 })
    expect(summaries.filter(summary => summary.state === "loading")).toHaveLength(loadingInitially)
    // Checkout outside the panel: Git metadata invalidation must refresh
    // HEAD/ref labels and choose a valid base, rather than keep the stale
    // previous branch selection and re-display an obsolete diff.
    branch = "main"
    counts = 15
    await act(async () => { notification?.(null); await Bun.sleep(300) })
    expect(refsReads).toBeGreaterThan(1)
    expect(summaries.at(-1)).toMatchObject({ state: "ready", kind: "diff", additions: 15 })
    const last = summaries.at(-1)
    expect(last?.state === "ready" && last.kind === "diff" ? last.detail : "")
      .toContain("main · branch · feature")
    expect(summaries.filter(summary => summary.state === "loading")).toHaveLength(loadingInitially)
    await act(async () => { reactRoot.unmount() })
    expect(notification).toBeUndefined()
  } finally {
    try { await act(async () => reactRoot.unmount()) } catch { /* Already unmounted. */ }
    dom.close()
    Object.defineProperty(globalThis, "window", { value: prior.window, configurable: true, writable: true })
    Object.defineProperty(globalThis, "document", { value: prior.document, configurable: true, writable: true })
    Object.defineProperty(globalThis, "navigator", { value: prior.navigator, configurable: true, writable: true })
    globalThis.ResizeObserver = prior.resize
    globalThis.Image = prior.image
    globalThis.requestAnimationFrame = prior.raf
    globalThis.cancelAnimationFrame = prior.cancelRaf
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prior.act
  }
})
