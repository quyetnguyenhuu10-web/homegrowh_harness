import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Tree, type NodeRendererProps, type TreeApi } from "react-arborist"
import type { ExplorerClient, ExplorerDirectory, ExplorerEntry, GitChangeSet } from "./types.js"
import { applyDirectory, applyGitStats, findEntry, inDirectory, releaseDirectory, visibleDirectories } from "./tree_state.js"
import { resolveVscodeIconsTreeIcon } from "./fileIcons/vscodeIcons.js"
// oxlint-disable-next-line import/no-unassigned-import -- Explorer-only stylesheet
import "./tree.css"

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
