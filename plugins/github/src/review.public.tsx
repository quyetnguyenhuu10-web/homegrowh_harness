import { useCallback, useRef, useState, type CSSProperties } from "react";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo } from "react";
import { Tree, type NodeRendererProps, type TreeApi } from "react-arborist";
import { File, PatchDiff, type BaseDiffOptions, type FileOptions } from "@pierre/diffs/react";
import type { ExplorerDirectory, ExplorerEntry, GitChangeSet, ExplorerFileView, GitLineStats } from "./explorer/types.js";
import { applyDirectory, applyGitStats, findEntry, inDirectory, releaseDirectory, visibleDirectories } from "./explorer/tree_state.js";
import { resolveVscodeIconsTreeIcon } from "@hh/file-explorer-icons";
import "./explorer/tree.css";
import "./diff/diff.css";
import { SplitBar, SPLIT_DEFAULT_RIGHT_WIDTH } from "./split_bar.js";
import type { ExplorerClient } from "./explorer/types.js";
import "./split_layout.css";
import type { GitOverviewSummary } from "./i18n/overview.contract.js";
import type { GitHubChangesProps } from "./changes/changes.contract.js";
import { createPortal } from "react-dom";
import type { GitChangeScope, GitComparisonRefs, GitChangedFile, GitCommit } from "./explorer/types.js";
import { ReviewIcon } from "./changes/icons.js";
import { overviewMessage } from "./i18n/overview.shared_leaf.js";
import "./changes/changes.css";

// oxlint-disable-next-line import/no-unassigned-import -- stylesheet for this layout


/** Two empty panels; only presentation state and splitter interaction live here. */
export function GitHubSplitLayout({ explorer }: { explorer?: ExplorerClient }) {
  const layout = useRef<HTMLElement>(null)
  const rightWidth = useRef(SPLIT_DEFAULT_RIGHT_WIDTH)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const resize = useCallback((nextRightWidth: number) => {
    if (rightWidth.current === nextRightWidth) return
    rightWidth.current = nextRightWidth
    layout.current?.style.setProperty("--github-explorer-width", `${nextRightWidth}px`)
  }, [])
  return <main ref={layout} className="github-split-layout"
    style={{ "--github-explorer-width": `${rightWidth.current}px` } as CSSProperties}>
    <section className="github-split-pane github-split-pane--left" aria-label="Vùng bên trái">
      {explorer && <FileDiffView explorer={explorer} filePath={selectedFile}/>}
    </section>
    <SplitBar rightWidth={rightWidth.current} onResize={resize}/>
    <section className="github-split-pane github-split-pane--right" aria-label="Vùng bên phải">
      {explorer
        ? <RepositoryTree explorer={explorer} onSelectFile={setSelectedFile}/>
        : <div className="github-explorer-connection-error">Không có kết nối Explorer với Electron.</div>}
    </section>
  </main>
}

/** The split view and change review share one tree/diff lifecycle owner. */
function NodeIcon({ name, type, expanded }: {
  name: string; type: ExplorerEntry["type"]; expanded: boolean
}) {
  return <img className="github-explorer-icon"
    src={resolveVscodeIconsTreeIcon(name, type === "directory", expanded)}
    alt="" aria-hidden="true" draggable={false}/>
}

type RenderedFileListener = (file: string, directory: string, mounted: boolean) => void
const RenderedFiles = createContext<RenderedFileListener>(() => undefined)
const SelectFile = createContext<(path: string) => void>(() => undefined)

function ExplorerRow({ node, style }: NodeRendererProps<ExplorerEntry>) {
  const item = node.data
  const reportRendered = useContext(RenderedFiles)
  const selectFile = useContext(SelectFile)
  useEffect(() => {
    const parent = node.parent?.data.path
    if (item.type !== "file" || !parent) return
    reportRendered(item.path, parent, true)
    return () => reportRendered(item.path, parent, false)
  }, [item.path, item.type, node.parent?.data.path, reportRendered])
  if (item.path.endsWith("\u0000error")) {
    return <div style={style} className="github-explorer-error" title={item.name}>{item.name}</div>
  }
  const directory = item.type === "directory"
  const { additions = 0, deletions = 0 } = directory ? {} : (item.git ?? {})
  return <button type="button" style={style}
    className="github-explorer-row" title={item.path}
    onClick={() => { if (directory) node.toggle(); else { node.select(); selectFile(item.path) } }}>
    <span className="github-explorer-indent" style={{ width: node.level * 16 }}/>
    <span className={directory && node.isOpen ? "github-explorer-chevron is-open" : "github-explorer-chevron"}>
      {directory && <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="m5 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
          strokeLinejoin="round"/></svg>}
    </span>
    <NodeIcon name={item.name} type={item.type} expanded={node.isOpen}/>
    <span className="github-explorer-name">{item.name}</span>
    {(additions > 0 || deletions > 0) && <span className="github-explorer-git">
      {additions > 0 && <span className="github-explorer-git-add">+{additions}</span>}
      {deletions > 0 && <span className="github-explorer-git-remove">-{deletions}</span>}
    </span>}
  </button>
}

/** React Arborist owns visible-row virtualization; only expanded directories materialize children. */
export function RepositoryTree({ explorer, onSelectFile, statsRevision }: {
  explorer: ExplorerClient
  onSelectFile?: (path: string) => void
  statsRevision?: GitChangeSet | null
}) {
  const [root, setRoot] = useState<ExplorerEntry | null>(null)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map())
  const [startupError, setStartupError] = useState<string | null>(null)
  const [noRepository, setNoRepository] = useState(false)
  const [height, setHeight] = useState(600)
  const container = useRef<HTMLDivElement>(null)
  const treeApi = useRef<TreeApi<ExplorerEntry> | undefined>(undefined)
  const programmaticClosing = useRef(new Set<string>())
  const inFlight = useRef(new Map<string, number>())
  const releasePending = useRef(new Map<string, Promise<void>>())
  const nextLoad = useRef(0)
  const refreshQueued = useRef(new Set<string>())
  const renderedFiles = useRef(new Map<string, string>())
  const knownStats = useRef(new Set<string>())
  const pendingStats = useRef(new Map<string, number>())
  const nextStats = useRef(0)
  const statsTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const view = useRef({ root, expanded })
  
  const requestRenderedStats = useCallback(() => {
    const current = view.current.root
    if (!current) return
    const groups = new Map<string, { files: string[]; tokens: Map<string, number> }>()
    for (const [file, directory] of renderedFiles.current) {
      if (knownStats.current.has(file) || pendingStats.current.has(file)) continue
      if (findEntry(current, file)?.type !== "file") continue
      const token = ++nextStats.current
      pendingStats.current.set(file, token)
      const group = groups.get(directory) ?? { files: [], tokens: new Map<string, number>() }
      group.files.push(file)
      group.tokens.set(file, token)
      groups.set(directory, group)
    }
    for (const [directory, group] of groups) {
      void explorer.loadStats(directory, group.files).then(stats => {
        if (stats.status === "stale") {
          // A watcher refresh or collapse superseded this calculation. No
          // renderer error and no successful-cache entry for a stale result.
          for (const file of group.files) {
            if (pendingStats.current.get(file) === group.tokens.get(file)) pendingStats.current.delete(file)
          }
          setTimeout(requestRenderedStats, 80)
          return
        }
        const latest = view.current.root
        const accepted = group.files.filter(file =>
          pendingStats.current.get(file) === group.tokens.get(file) &&
          renderedFiles.current.has(file) && latest && findEntry(latest, file)?.type === "file")
        for (const file of accepted) {
          pendingStats.current.delete(file)
          knownStats.current.add(file)
        }
        if (accepted.length) {
          const acceptedSet = new Set(accepted)
          setRoot(currentRoot => currentRoot ? applyGitStats(currentRoot, {
            ...stats,
            requested: accepted,
            changes: stats.changes.filter(change => acceptedSet.has(change.path)),
          }) : currentRoot)
        }
        for (const file of group.files) {
          if (pendingStats.current.get(file) === group.tokens.get(file)) pendingStats.current.delete(file)
        }
        return undefined
      }).catch(error => {
        const message = error instanceof Error ? error.message : String(error)
        const released = message === "Directory load was released" || (error instanceof Error && error.name === "AbortError")
        for (const file of group.files) {
          if (pendingStats.current.get(file) !== group.tokens.get(file)) continue
          pendingStats.current.delete(file)
          if (!released && renderedFiles.current.has(file)) knownStats.current.add(file)
        }
        if (!released && group.files.some(file => renderedFiles.current.has(file))) {
          setErrors(old => new Map(old).set(directory, message))
        }
      })
    }
  }, [explorer])

  const scheduleStats = useCallback(() => {
    if (statsTimer.current !== null) return
    // Arborist mounts a batch of virtual rows in the same frame. Query them
    // together, not as one Git subprocess group per mounted row.
    statsTimer.current = setTimeout(() => {
      statsTimer.current = null
      requestRenderedStats()
    }, 50)
  }, [requestRenderedStats])

  useEffect(() => () => {
    if (statsTimer.current !== null) clearTimeout(statsTimer.current)
  }, [])

  useLayoutEffect(() => {
    view.current = { root, expanded }
    scheduleStats()
  }, [root, expanded, scheduleStats])

  useEffect(() => {
    knownStats.current.clear()
    pendingStats.current.clear()
    scheduleStats()
  }, [statsRevision, scheduleStats])

  const onRenderedFile = useCallback<RenderedFileListener>((file, directory, mounted) => {
    if (mounted) {
      renderedFiles.current.set(file, directory)
      scheduleStats()
    } else {
      renderedFiles.current.delete(file)
      pendingStats.current.delete(file)
    }
  }, [scheduleStats])
  useEffect(() => {
    if (!container.current) return
    const element = container.current
    const measure = () => { setHeight(element.clientHeight) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const loadDirectory = useCallback((path: string) => {
    if (inFlight.current.has(path)) { refreshQueued.current.add(path); return }
    const id = ++nextLoad.current
    inFlight.current.set(path, id)
    setErrors(old => { const next = new Map(old); next.delete(path); return next })
    void (async () => {
      try {
        const pending = releasePending.current.get(path)
        if (pending) await pending
        if (inFlight.current.get(path) !== id) return
        let result: ExplorerDirectory
        do {
          refreshQueued.current.delete(path)
          result = await explorer.loadDirectory(path)
          if (inFlight.current.get(path) !== id) return
        } while (refreshQueued.current.has(path))
        const oldDirectory = view.current.root && findEntry(view.current.root, path)
        for (const child of oldDirectory?.children ?? []) {
          if (child.type !== "file") continue
          knownStats.current.delete(child.path)
          pendingStats.current.delete(child.path)
        }
        // One commit after the last queued refresh; keep the current list on
        // screen until the replacement snapshot is fully enumerated.
        setRoot(current => current ? applyDirectory(current, result.path, result.children) : current)
        // When the list is unchanged, applyDirectory deliberately preserves
        // root identity. The already-rendered rows still need fresh Git stats.
        scheduleStats()
      } catch (error) {
        if (inFlight.current.get(path) === id) {
          setErrors(old => new Map(old).set(path, error instanceof Error ? error.message : String(error)))
        }
      } finally {
        if (inFlight.current.get(path) === id) {
          inFlight.current.delete(path)
        }
      }
    })()
  }, [explorer, scheduleStats])

  useEffect(() => explorer.onDirectoryChanged(directory => {
    const { root: current, expanded: open } = view.current
    if (!current) return
    const materialized = visibleDirectories(current, open)
    if (directory === null) {
      for (const path of materialized) loadDirectory(path)
    } else if (materialized.includes(directory)) loadDirectory(directory)
  }), [explorer, loadDirectory])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const value = await explorer.root()
        if (!active) return
        if (!value) { setNoRepository(true); return }
        setRoot({ ...value, type: "directory", enumerated: false, children: [] })
        setExpanded(new Set([value.path]))
        loadDirectory(value.path)
      } catch (error) {
        if (active) setStartupError(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => { active = false }
  }, [explorer, loadDirectory])

  const toggle = useCallback((nodePath: string) => {
    if (programmaticClosing.current.has(nodePath)) return
    const node = root ? findEntry(root, nodePath) : null
    if (!node || node.type !== "directory") return
    const opening = !expanded.has(node.path)
    if (!opening) {
      // Arborist owns its open state. Close loaded descendants there as well,
      // otherwise reopened parents would expose released children as expanded.
      for (const childPath of expanded) {
        if (childPath === node.path || !inDirectory(childPath, node.path)) continue
        programmaticClosing.current.add(childPath)
        try { treeApi.current?.close(childPath) } finally { programmaticClosing.current.delete(childPath) }
      }
      setRoot(current => current ? releaseDirectory(current, node.path) : current)
      setErrors(old => new Map([...old].filter(([path]) => !inDirectory(path, node.path))))
      for (const path of inFlight.current.keys()) {
        if (inDirectory(path, node.path)) inFlight.current.delete(path)
      }
      for (const path of refreshQueued.current) {
        if (inDirectory(path, node.path)) refreshQueued.current.delete(path)
      }
      for (const file of knownStats.current) {
        if (inDirectory(file, node.path)) knownStats.current.delete(file)
      }
      for (const file of pendingStats.current.keys()) {
        if (inDirectory(file, node.path)) pendingStats.current.delete(file)
      }
      for (const file of renderedFiles.current.keys()) {
        if (inDirectory(file, node.path)) renderedFiles.current.delete(file)
      }
      const pending = explorer.releaseDirectory(node.path).catch(error => {
        setErrors(old => new Map(old).set(node.path, error instanceof Error ? error.message : String(error)))
      })
      releasePending.current.set(node.path, pending)
      void pending.then(() => {
        if (releasePending.current.get(node.path) === pending) releasePending.current.delete(node.path)
        return undefined
      })
    }
    setExpanded(old => opening ? new Set(old).add(node.path) :
      new Set([...old].filter(path => !inDirectory(path, node.path))))
    if (opening && !node.enumerated) loadDirectory(node.path)
  }, [root, expanded, explorer, loadDirectory])

  const childrenAccessor = useCallback((item: ExplorerEntry): ExplorerEntry[] | null => {
    if (item.type !== "directory") return null
    const error = errors.get(item.path)
    if (error) return [{ name: error, path: `${item.path}\u0000error`, type: "other" }]
    // [] still makes Arborist treat the directory as expandable. No synthetic
    // loading row is ever mounted and then replaced by the actual children.
    return item.children ?? []
  }, [errors])

  const data = useMemo(() => root ? [root] : [], [root])
  return <div className="github-explorer" ref={container}>
    {noRepository && <div className="github-explorer-note github-explorer-empty">Chưa chọn repository. Khởi động với --repo &lt;path&gt;.</div>}
    {startupError && <div className="github-explorer-error">{startupError}</div>}
    {root && <RenderedFiles.Provider value={onRenderedFile}>
      <SelectFile.Provider value={onSelectFile ?? (() => undefined)}>
      <Tree<ExplorerEntry> ref={treeApi} data={data} idAccessor="path" childrenAccessor={childrenAccessor}
        openByDefault={false} initialOpenState={{ [root.path]: true }}
        disableDrag disableDrop disableEdit disableMultiSelection rowHeight={26}
        overscanCount={6} indent={0} width="100%" height={height}
        onToggle={toggle} aria-label="Cây thư mục repository">
        {ExplorerRow}
      </Tree>
      </SelectFile.Provider>
    </RenderedFiles.Provider>}
  </div>
}

const options = {
  theme: "pierre-dark-vibrant",
  themeType: "dark",
  diffStyle: "unified",
  diffIndicators: "bars",
  disableFileHeader: true,
  overflow: "scroll",
  hunkSeparators: "line-info-basic",
  expandUnchanged: false,
  lineDiffType: "word-alt",
} satisfies BaseDiffOptions

const fileOptions = {
  theme: "pierre-dark-vibrant",
  themeType: "dark",
  disableFileHeader: true,
  overflow: "scroll",
} satisfies FileOptions<undefined>

/** Use the same pulse and palette as the app startup skeleton. */
function FileDiffSkeleton() {
  return <div className="github-diff-skeleton" role="status" aria-label="Đang mở file" aria-busy="true">
    {Array.from({ length: 16 }, (_, row) =>
      <div className="github-diff-skeleton-row" key={row} aria-hidden="true">
        <span className="github-diff-skeleton-gutter"/>
        <span className="github-diff-skeleton-line"/>
      </div>)}
  </div>
}

export function FileDiffView({ explorer, filePath, readDiff, lineStats, refreshToken, loading = false }: {
  explorer: ExplorerClient
  filePath: string | null
  readDiff?: (path: string) => Promise<ExplorerFileView | {path: string; kind: "binary"}>
  lineStats?: GitLineStats
  refreshToken?: number
  loading?: boolean
}) {
  const [loaded, setLoaded] = useState<{
    path: string
    data?: ExplorerFileView | {path: string; kind: "binary"}
    error?: string
  } | null>(null)

  useEffect(() => {
    let active = true
    if (filePath === null) return () => { active = false }
    // Keep the already rendered diff on screen during a realtime refresh.
    // The skeleton is only for a newly selected file.
    setLoaded(previous => previous?.path === filePath ? previous : { path: filePath })
    void (async () => {
      try {
        const result = await (readDiff ? readDiff(filePath) : explorer.readFileDiff(filePath))
        if (active) setLoaded(previous => {
          const before = previous?.data
          const unchanged = previous?.path === filePath && before?.kind === result.kind &&
            (result.kind === "diff"
              ? before?.kind === "diff" && before.patch === result.patch
              : result.kind === "file"
                ? before?.kind === "file" && before.content === result.content
                : before?.kind === "binary")
          return unchanged && !previous.error ? previous : { path: filePath, data: result }
        })
      } catch (reason) {
        if (active) setLoaded({
          path: filePath,
          error: reason instanceof Error ? reason.message : String(reason),
        })
      }
    })()
    return () => { active = false }
  }, [explorer, filePath, readDiff, refreshToken])

  // A new selection must show its skeleton on the *first render*, not wait
  // for useEffect to clear the previous file's content after painting.
  const current = loaded?.path === filePath ? loaded : null
  const data = current?.data
  const error = current?.error
  const name = filePath?.split(/[\\/]/u).at(-1) ?? ""
  return <div className="github-diff-view" aria-label="Nội dung diff của file">
    {filePath && <header className="github-diff-header" title={filePath}>
      <img src={resolveVscodeIconsTreeIcon(name, false, false)} alt="" aria-hidden="true" draggable={false}/>
      <span className="github-diff-name">{name}</span>
      {lineStats && <span className="github-diff-header-stats" aria-label="Thống kê thay đổi">
        <span className="github-diff-add">+{lineStats.additions.toLocaleString("en-US")}</span>
        <span className="github-diff-delete">-{lineStats.deletions.toLocaleString("en-US")}</span>
      </span>}
      {data?.kind === "file" && !lineStats &&
        <span className="github-diff-unchanged">Không có thay đổi Git</span>}
    </header>}
    <div className="github-diff-content">
      {error && <div className="github-diff-error" role="alert">{error}</div>}
      {data?.kind === "binary" && <div className="github-diff-binary">Binary file not shown</div>}
      {data?.kind === "diff" && !data.patch.trim() &&
        <div className="github-diff-binary">No changes in this comparison</div>}
      {(loading && !filePath || filePath && !data && !error) && <FileDiffSkeleton/>}
      {data?.kind === "diff" && data.patch.trim() && <PatchDiff key={filePath} className="github-diff-code"
        patch={data.patch} options={options} disableWorkerPool/>}
      {data?.kind === "file" && <File key={filePath} className="github-diff-code"
        file={{ name: data.path, contents: data.content }} options={fileOptions} disableWorkerPool/>}
    </div>
  </div>
}

// oxlint-disable-next-line import/no-unassigned-import -- required by both demo and isolated plugin panel

// oxlint-disable-next-line import/no-unassigned-import -- Review UI stylesheet


const modes: ReadonlyArray<{ value: GitChangeScope; label: string }> = [
  { value: "uncommitted", label: "Uncommitted" },
  { value: "unstaged", label: "Unstaged" },
  { value: "staged", label: "Staged" },
  { value: "committed", label: "Committed" },
  { value: "branch", label: "Branch" },
]
const EMPTY_CHANGES: readonly GitChangedFile[] = []
const EXPLORER_DEFAULT_WIDTH = 250

/** The change-review UI owns its selected comparison's derived tree and its
 * invalidation lifetime. Keeping this in the only owning view prevents a second
 * Public group from coordinating that same changing snapshot. */
function useChangesExplorer(explorer: ExplorerClient, root: string | null,
  files: readonly GitChangedFile[], filter: string): ExplorerClient {
  const snapshot = useMemo(() => {
    const directories = new Map<string, Map<string, ExplorerEntry>>()
    const separator = root?.includes("\\") ? "\\" : "/"
    const basename = (path: string) => path.split(/[\\/]/u).at(-1) ?? path
    if (root) directories.set(root, new Map())
    for (const file of files) {
      if (!root) break
      if (!file.path.startsWith(root + separator)) continue
      const relativePath = file.path.slice(root.length + 1)
      if (!relativePath) continue
      if (filter && !relativePath.toLocaleLowerCase().includes(filter.toLocaleLowerCase())) continue
      let parent = root
      const parts = relativePath.split(separator)
      for (const name of parts.slice(0, -1)) {
        const path = `${parent}${separator}${name}`
        const entries = directories.get(parent)!
        if (!entries.has(path)) entries.set(path, { name, path, type: "directory" })
        if (!directories.has(path)) directories.set(path, new Map())
        parent = path
      }
      directories.get(parent)!.set(file.path, {
        name: basename(file.path), path: file.path, type: "file",
        git: { additions: file.additions, deletions: file.deletions },
      })
    }
    return { directories, counts: new Map(files.map(file => [file.path, file])) }
  }, [root, files, filter])
  const current = useRef(snapshot)
  const listeners = useRef(new Set<(path: string | null) => void>())
  useLayoutEffect(() => {
    if (current.current === snapshot) return
    current.current = snapshot
    // Refresh materialized directories without remounting the virtualized tree.
    for (const listener of listeners.current) listener(null)
  }, [snapshot])

  return useMemo(() => {
    const basename = (path: string) => path.split(/[\\/]/u).at(-1) ?? path
    return {
      ...explorer,
      root: async () => root ? { name: basename(root), path: root } : null,
      loadDirectory: async (path: string) => {
        const entries = current.current.directories.get(path)
        if (!entries) throw new Error("Folder does not belong to this comparison")
        const children = [...entries.values()].sort((a, b) =>
          Number(b.type === "directory") - Number(a.type === "directory") ||
          a.name.localeCompare(b.name, "en", { numeric: true }))
        return { path, children }
      },
      loadStats: async (path: string, requested: string[]) => ({
        path, status: "ready" as const, requested,
        changes: requested.flatMap(file => {
          const stat = current.current.counts.get(file)
          return stat ? [{ path: file, additions: stat.additions, deletions: stat.deletions }] : []
        }),
      }),
      releaseDirectory: async () => undefined,
      onDirectoryChanged: (listener: (path: string | null) => void) => {
        listeners.current.add(listener)
        return () => { listeners.current.delete(listener) }
      },
    }
  }, [explorer, root])
}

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

export function GitHubChanges({ explorer, showInlineErrors = true, onMount, onSummary }: GitHubChangesProps) {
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
  const publishedSummary = useRef<GitOverviewSummary | null>(null)
  const watchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [revision, setRevision] = useState(0)
  const [refRevision, setRefRevision] = useState(0)
  const publish = useCallback((summary: GitOverviewSummary) => {
    // Git watcher invalidations may be frequent, including index-only events.
    // Never bounce a ready Overview to loading or repaint unchanged counts.
    if (JSON.stringify(publishedSummary.current) === JSON.stringify(summary)) return
    publishedSummary.current = summary
    onSummary?.(summary)
  }, [onSummary])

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
        setRefs(previous => previous?.branch === available.branch &&
          previous.defaultRef === available.defaultRef &&
          previous.refs.length === available.refs.length &&
          previous.refs.every((ref, index) => ref === available.refs[index])
          ? previous : available)
        setBase(previous => previous && available.refs.includes(previous)
          ? previous : available.defaultRef ?? undefined)
        // A checkout changes HEAD, so a previously picked commit may no
        // longer be in the active branch's history.
        if (refs?.branch && refs.branch !== available.branch) setCommit(undefined)
        // Git ref/HEAD changes must refresh diff only AFTER the valid branch
        // and base selection have been reloaded. Otherwise large repositories
        // briefly recompute against a removed/stale ref and leave a stale/error
        // summary until the user manually chooses a branch.
        if (refRevision > 0) setRevision(value => value + 1)
      } catch (reason) {
        if (live) {
          setError(String(reason))
          publish({ state: "error", ...overviewMessage("overview.refsError") })
        }
      }
    })()
    return () => { live = false }
  }, [explorer, publish, refRevision])

  useEffect(() => {
    const unsubscribe = explorer.onDirectoryChanged(directory => {
      // A committed tree is immutable; filesystem edits cannot change a
      // branch comparison. Only a Git/ref event needs to refresh it.
      if (scope === "committed" && directory !== null) return
      if (directory === null) committedCache.current.clear()
      if (watchTimer.current !== null) clearTimeout(watchTimer.current)
      watchTimer.current = setTimeout(() => {
        watchTimer.current = null
        // Metadata events reload refs before running the diff; ordinary file
        // changes only need the already selected comparison refreshed.
        if (directory === null) setRefRevision(value => value + 1)
        else setRevision(value => value + 1)
      }, 180)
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
    // Only the initial snapshot has a loading phase. Later watcher signals
    // refresh Git's authoritative diff in the background without hiding the
    // last confirmed additions/deletions.
    if (!publishedSummary.current)
      publish({ state: "loading", ...overviewMessage("overview.diffLoading") })
    // Branch includes the current tracked working tree and must never reuse
    // a completed snapshot after filesystem changes.
    const immutable = scope === "committed"
    const cacheKey = JSON.stringify([scope, base, commit])
    const changedComparison = comparisonKey.current !== cacheKey
    comparisonKey.current = cacheKey
    const cached = immutable ? committedCache.current.get(cacheKey) : undefined
    const display = (next: GitChangeSet) => {
      if (next.countsReady) publish({ state: "ready", kind: "diff",
        additions: next.additions, deletions: next.deletions,
        detail: [next.branch, scope, base, commit].filter(Boolean).join(" · ") })
      const suggested = firstVisibleFile(next.files, root)
      setChanges(previous => {
        if (previous && previous.branch === next.branch &&
          previous.scope === next.scope && previous.base === next.base &&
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
        if (requestId.current === id) {
          setError(String(reason))
          publish({ state: "error", ...overviewMessage("overview.diffError") })
        }
      }
    })()
    return () => { requestId.current++ }
  }, [explorer, scope, base, commit, root, refs, revision, publish])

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
    ++requestId.current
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
