import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { ExplorerClient, GitChangeScope, GitChangeSet, GitComparisonRefs, GitChangedFile, GitCommit } from "../explorer/types.js"
import { RepositoryTree } from "../explorer/tree.public.js"
import { useChangesExplorer } from "../explorer/changes_explorer.public.js"
import { FileDiffView } from "../diff/diff.public.js"
import { SplitBar } from "../split_bar.js"
import type { CSSProperties } from "react"
import { ReviewIcon } from "./icons.js"
// oxlint-disable-next-line import/no-unassigned-import -- required by both demo and isolated plugin panel
import "../split_layout.css"
// oxlint-disable-next-line import/no-unassigned-import -- Review UI stylesheet
import "./changes.css"

const modes: ReadonlyArray<{ value: GitChangeScope; label: string }> = [
  { value: "uncommitted", label: "Uncommitted" },
  { value: "unstaged", label: "Unstaged" },
  { value: "staged", label: "Staged" },
  { value: "committed", label: "Committed" },
  { value: "branch", label: "Branch" },
]
const EMPTY_CHANGES: readonly GitChangedFile[] = []
const EXPLORER_DEFAULT_WIDTH = 250

function firstVisibleFile(files: readonly GitChangedFile[], root: string | null): string | null {
  if (!root) return files[0]?.path ?? null
  const groupCounts = new Map<string, number>()
  const firstSegment = (path: string): string =>
    path.slice(root.length).replace(/^[\\/]/u, "").split(/[\\/]/u)[0] ?? ""
  for (const file of files) {
    const group = firstSegment(file.path)
    groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1)
  }
  return files.find(file => (groupCounts.get(firstSegment(file.path)) ?? 0) <= 8)?.path ??
    files[0]?.path ?? null
}

export function GitHubChanges({ explorer, showInlineErrors = true, onMount }: {
  explorer: ExplorerClient
  showInlineErrors?: boolean
  onMount?: () => void
}) {
  const [scope, setScope] = useState<GitChangeScope>("branch")
  const [refs, setRefs] = useState<GitComparisonRefs | null>(null)
  const [base, setBase] = useState<string | undefined>()
  const [commit, setCommit] = useState<string | undefined>()
  const [commitListing, setCommitListing] = useState<{
    base: string | undefined; commits: GitCommit[]; error: string | null
  } | null>(null)
  const [changes, setChanges] = useState<GitChangeSet | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [root, setRoot] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [branchSearch, setBranchSearch] = useState("")
  const [menu, setMenu] = useState<"scope" | "commits" | "refs" | null>(null)
  const toolbarRef = useRef<HTMLElement>(null)
  const splitLayoutRef = useRef<HTMLElement>(null)
  const [error, setError] = useState<string | null>(null)
  // The inner splitter owns a CSS dimension, not the Git comparison state.
  // Mutating that dimension must never reconcile FileDiffView or RepositoryTree.
  const explorerWidth = useRef(EXPLORER_DEFAULT_WIDTH)
  const requestId = useRef(0)
  const committedCache = useRef(new Map<string, GitChangeSet>())
  const comparisonKey = useRef<string | null>(null)
  const watchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (!onMount) return
    const frame = requestAnimationFrame(onMount)
    return () => cancelAnimationFrame(frame)
  }, [onMount])

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !toolbarRef.current?.contains(event.target)) setMenu(null)
    }
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(null) }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", escape)
    }
  }, [])

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const [repo, available] = await Promise.all([explorer.root(), explorer.comparisonRefs()])
        if (!live) return
        setRoot(repo?.path ?? null)
        setRefs(available)
        setBase(available.defaultRef ?? undefined)
      } catch (reason) {
        if (live) setError(String(reason))
      }
    })()
    return () => { live = false }
  }, [explorer])

  useEffect(() => {
    const unsubscribe = explorer.onDirectoryChanged(directory => {
      // A committed tree is immutable; filesystem edits cannot change a
      // branch comparison. Only a Git/ref event needs to refresh it.
      if (scope === "committed" && directory !== null) return
      if (directory === null) committedCache.current.clear()
      if (watchTimer.current !== null) clearTimeout(watchTimer.current)
      watchTimer.current = setTimeout(() => {
        watchTimer.current = null
        setRevision(value => value + 1)
      }, 650)
    })
    return () => {
      unsubscribe()
      if (watchTimer.current !== null) clearTimeout(watchTimer.current)
    }
  }, [explorer, scope])

  useEffect(() => {
    if (menu !== "commits") return
    let active = true
    void (async () => {
      try {
        const items = await explorer.commits(base)
        if (active) setCommitListing({ base, commits: items, error: null })
      } catch (reason) {
        if (active) setCommitListing({ base, commits: [],
          error: reason instanceof Error ? reason.message : String(reason) })
      }
    })()
    return () => { active = false }
  }, [explorer, base, menu])

  useEffect(() => {
    if (!root || !refs) return
    const id = ++requestId.current
    setError(null)
    // Branch includes the current tracked working tree and must never reuse
    // a completed snapshot after filesystem changes.
    const immutable = scope === "committed"
    const cacheKey = JSON.stringify([scope, base, commit])
    const changedComparison = comparisonKey.current !== cacheKey
    comparisonKey.current = cacheKey
    const cached = immutable ? committedCache.current.get(cacheKey) : undefined
    const display = (next: GitChangeSet) => {
      const suggested = firstVisibleFile(next.files, root)
      setChanges(previous => {
        if (previous && previous.scope === next.scope && previous.base === next.base &&
          previous.countsReady === next.countsReady &&
          previous.additions === next.additions && previous.deletions === next.deletions &&
          previous.files.length === next.files.length &&
          previous.files.every((file, index) => {
            const other = next.files[index]
            return other && file.path === other.path && file.status === other.status &&
              file.additions === other.additions && file.deletions === other.deletions &&
              file.binary === other.binary
          })) return previous
        return next
      })
      setSelected(current => current && next.files.some(f => f.path === current)
        ? current : suggested)
    }
    // Keep an already displayed comparison mounted during a realtime refresh;
    // never clear the tree and reconstruct its scroll/expansion state.
    if (changedComparison) setChanges(null)
    if (cached) {
      display(cached)
      return () => { requestId.current++ }
    }
    void (async () => {
      try {
        // One authoritative Git snapshot, one UI commit. The previous
        // raw/numstat two-pass flow remounted the tree after first paint.
        const next = await explorer.changes(scope, base, commit)
        if (requestId.current !== id) return
        if (immutable) committedCache.current.set(cacheKey, next)
        display(next)
      } catch (reason) {
        if (requestId.current === id) setError(String(reason))
      }
    })()
    return () => { requestId.current++ }
  }, [explorer, scope, base, commit, root, refs, revision])

  const files = changes?.files ?? EMPTY_CHANGES
  const readDiff = useCallback((path: string) => explorer.readChangeDiff(path, scope, base, commit,
    files.find(file => file.path === path)?.previousPath),
  [explorer, scope, base, commit, files])
  const changesExplorer = useChangesExplorer(explorer, root, files, search)
  const mode = (modes.find(item => item.value === scope)?.label ?? "Branch") +
    (scope === "committed" && commit ? ` · ${commit.slice(0, 7)}` : "")
  const loadedCommits = commitListing && commitListing.base === base ? commitListing : null
  const selectComparison = (nextScope: GitChangeScope, nextBase: string | undefined,
    nextCommit?: string) => {
    // Selecting the active option is an explicit refresh, not a state change.
    // Clearing 'changes' without changing any effect dependency left the UI
    // empty forever until the user switched to a different scope.
    const sameSelection = scope === nextScope && base === nextBase && commit === nextCommit
    committedCache.current.delete(JSON.stringify([nextScope, nextBase, nextCommit]))
    if (sameSelection) {
      setRevision(value => value + 1)
    } else {
      setSelected(null)
      setChanges(null)
      setScope(nextScope)
      setBase(nextBase)
      setCommit(nextCommit)
    }
    setMenu(null)
  }
  const scopeOption = (item: typeof modes[number]) => <button type="button" key={item.value}
    className="github-review-menu-option" onClick={() => {
      if (item.value === "committed") {
        setCommitListing(null)
        setMenu("commits")
        return
      }
      selectComparison(item.value, base)
    }}>
    {item.label}
    {item.value === "committed" ? <ReviewIcon name="right" size={15}/> :
      scope === item.value ? <ReviewIcon name="check" size={15}/> : null}
  </button>
  const resize = useCallback((nextRightWidth: number) => {
    if (explorerWidth.current === nextRightWidth) return
    explorerWidth.current = nextRightWidth
    splitLayoutRef.current?.style.setProperty("--github-explorer-width", `${nextRightWidth}px`)
  }, [])
  const toolbar = (
    <header className="github-review-toolbar" ref={toolbarRef}>
      <div className="github-review-menu-anchor">
        <button className="github-review-pill" type="button" aria-expanded={menu === "scope"}
          onClick={() => setMenu(current => current === "scope" ? null : "scope")}>
          <span>{mode}</span><ReviewIcon name="down" size={12}/>
          <span className="github-review-add">
            {changes?.countsReady ? `+${changes.additions.toLocaleString("en-US")}` : "+…"}
          </span>
          <span className="github-review-delete">
            {changes?.countsReady ? `-${changes.deletions.toLocaleString("en-US")}` : "-…"}
          </span>
        </button>
        {menu === "scope" && <div className="github-review-menu github-review-scope-menu">
          {modes.slice(0, 3).map(scopeOption)}
          <div className="github-review-menu-divider"/>
          {modes.slice(3).map(scopeOption)}
        </div>}
        {menu === "commits" && <div className="github-review-menu github-review-commit-menu">
          <button type="button" className="github-review-menu-option"
            onClick={() => setMenu("scope")}>
            <ReviewIcon name="left" size={14}/> Committed
          </button>
          <div className="github-review-menu-divider"/>
          <button type="button" className="github-review-menu-option"
            onClick={() => {
              selectComparison("committed", base)
            }}>All committed changes {scope === "committed" && !commit && <ReviewIcon name="check" size={15}/>}</button>
          <div className="github-review-menu-divider"/>
          <div className="github-review-commit-list">
            {!loadedCommits &&
              <div className="github-review-commit-loading" role="status"
                aria-label="Đang tải danh sách commit" aria-busy="true">
                {Array.from({ length: 6 }, (_, index) => <div className="github-review-commit-loading-row"
                  key={index} aria-hidden="true"><span/><span/></div>)}
              </div>}
            {loadedCommits?.commits.map(item => <button type="button" className="github-review-menu-option github-review-commit-item"
              key={item.hash} title={item.subject}
              onClick={() => {
                selectComparison("committed", base, item.hash)
              }}>
              <span className="github-review-commit-subject">{item.subject}</span>
              <span className="github-review-commit-hash">{item.hash.slice(0, 7)}</span>
              {commit === item.hash && <ReviewIcon name="check" size={15}/>}
            </button>)}
            {loadedCommits && loadedCommits.commits.length === 0 && !loadedCommits.error &&
              <div className="github-review-no-refs">No committed changes</div>}
            {showInlineErrors && loadedCommits?.error &&
              <div className="github-review-error">{loadedCommits.error}</div>}
          </div>
        </div>}
      </div>
      <div className="github-review-menu-anchor">
        <button type="button" className="github-review-pill github-review-base-pill"
          aria-expanded={menu === "refs"} onClick={() => setMenu(current => current === "refs" ? null : "refs")}>
          <span>{refs?.branch ?? "HEAD"}</span><span className="github-review-arrow">→</span>
          <span>{base ?? "HEAD"}</span><ReviewIcon name="down" size={12}/>
        </button>
        {menu === "refs" && <div className="github-review-menu github-review-refs-menu">
          <label className="github-review-ref-filter"><ReviewIcon name="search" size={14}/>
            <input type="search" aria-label="Search branches" autoFocus
              placeholder="Search branches" value={branchSearch}
              onChange={event => setBranchSearch(event.target.value)}/>
          </label>
          <div className="github-review-menu-title">Branches</div>
          <div className="github-review-refs-list">
            {refs?.refs.filter(ref => ref.toLowerCase().includes(branchSearch.toLowerCase()))
              .sort((a, b) => Number(b === base) - Number(a === base) ||
                a.localeCompare(b, "en")).map(ref =>
              <button type="button" key={ref} className="github-review-menu-option"
                onClick={() => {
                  selectComparison("branch", ref)
                  setBranchSearch("")
                }}>
                <span className="github-review-ref-name"><ReviewIcon name="branch" size={15}/> {ref}</span>
                {base === ref && <ReviewIcon name="check" size={15}/>}
              </button>)}
            {refs && refs.refs.length === 0 &&
              <div className="github-review-no-refs">No other branches</div>}
          </div>
        </div>}
      </div>
    </header>
  )
  const summary = showInlineErrors && error
    ? <div role="alert" className="github-review-error">{error}</div>
    : null
  const diffContent = (<>
        <FileDiffView key={`${scope}:${base ?? ""}:${commit ?? ""}`}
          explorer={explorer} filePath={selected} readDiff={readDiff}
          refreshToken={revision}
          loading={!changes && !error}
          lineStats={changes?.countsReady ? files.find(file => file.path === selected) : undefined}/>
  </>)
  const treeContent = (<>
          <div className="github-review-filter">
            <ReviewIcon name="search" size={15}/>
            <input type="search" placeholder="Filter files..." aria-label="Filter changed files"
              value={search} onChange={event => setSearch(event.target.value)}/>
          </div>
          {root && changes && <RepositoryTree
            key={`changes:${scope}:${base ?? ""}:${commit ?? ""}:${search}`}
            explorer={changesExplorer}
            statsRevision={changes}
            onSelectFile={setSelected}/>}
          {!changes && !error && <div className="github-review-tree-loading"
            role="status" aria-label="Đang đọc thay đổi Git" aria-busy="true">
            {Array.from({ length: 11 }, (_, i) => <span key={i}/>)}
          </div>}
  </>)
  const hosted = typeof document !== "undefined" && !!document.getElementById("hh-panel-shell")
  if (hosted) {
    const slot = (id: string): HTMLElement => {
      const element = document.getElementById(id)
      if (!element) throw Error(`Desktop Host did not provide Git panel slot ${id}`)
      return element
    }
    return <>
      {createPortal(toolbar, slot("hh-panel-heading"))}
      {createPortal(summary, slot("hh-panel-summary"))}
      {createPortal(diffContent, slot("hh-panel-diff"))}
      {createPortal(<div className="github-review-tree-panel" style={{height:"100%", width:"100%"}}>
        {treeContent}
      </div>, slot("hh-panel-tree"))}
    </>
  }
  // Standalone demo only: production split frames and controls are Host-owned.
  return <main className="github-review">
    {toolbar}
    {summary}
    <section ref={splitLayoutRef} className="github-split-layout github-review-body"
      style={{ "--github-explorer-width": `${explorerWidth.current}px` } as CSSProperties}>
      <section className="github-split-pane github-split-pane--left" aria-label="Diff preview">
        {diffContent}
      </section>
      <SplitBar rightWidth={explorerWidth.current} onResize={resize} rightMinWidth={240}/>
      <section className="github-split-pane github-split-pane--right github-review-tree-panel">
        {treeContent}
      </section>
    </section>
  </main>
}
