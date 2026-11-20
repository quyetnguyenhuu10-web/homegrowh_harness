import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { FileTreeClient } from "./tree.contract.js"
import type { Changes, Directory, Entry, Status } from "../protocol.js"

type Row = Entry & { depth: number }
const ROW_HEIGHT = 26
/** Flat virtual rows, with data and watches only for expanded directories. */
export function FileTree({ client, status, tabKey = 0, changes, selected, onSelect, onMissing, onError, filter, renderIcon }: {
  client: FileTreeClient; status: Status; tabKey?: number; changes: Changes | null; selected: string | null; filter: string
  onSelect(path: string): void; onMissing(path: string): void; onError(cause: unknown): void
  renderIcon(name: string, directory: boolean, expanded: boolean, onError: (cause: unknown) => void): ReactNode
}) {
  const [directories, setDirectories] = useState<Map<string, Entry[]>>(new Map())
  const directoriesRef = useRef(directories)
  const [expanded, setExpanded] = useState(new Set([""]))
  const expandedRef = useRef(expanded)
  const [pending, setPending] = useState(new Set<string>())
  const [scroll, setScroll] = useState(0)
  const [height, setHeight] = useState(400)
  const [focus, setFocus] = useState(0)
  const container = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  const tokens = useRef(new Map<string, number>())
  const epoch = status.epoch
  /** Discard stale cached descendants and the tab's ownership of their
   * watches. This is also needed if a parent watcher reports a rename before
   * the user clicks an old tree row. */
  const forget = useCallback((path: string, removeParentRow: boolean) => {
    if (!path) return
    const descendant = (item: string) => item === path || item.startsWith(path + "/")
    const nextExpanded = new Set([...expandedRef.current].filter(item => !descendant(item)))
    for (const item of tokens.current.keys()) if (descendant(item))
      tokens.current.set(item, (tokens.current.get(item) ?? 0) + 1)
    expandedRef.current = nextExpanded
    setExpanded(nextExpanded)
    const nextDirectories = new Map([...directoriesRef.current].filter(([key]) => !descendant(key)))
    if (removeParentRow) {
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
      if (nextDirectories.has(parent)) nextDirectories.set(parent,
        nextDirectories.get(parent)!.filter(entry => entry.path !== path))
    }
    directoriesRef.current = nextDirectories
    setDirectories(nextDirectories)
    onMissing(path)
    void client.invoke("release", { path, epoch, tabKey }).catch(cause => { if (alive.current) onError(cause) })
  }, [client, epoch, tabKey, onError, onMissing])
  const load = useCallback(async (path: string) => {
    if (!expandedRef.current.has(path)) return
    const token = (tokens.current.get(path) ?? 0) + 1
    tokens.current.set(path, token)
    setPending(previous => new Set(previous).add(path))
    try {
      const result = await client.invoke<Directory>("directory", { path, epoch, tabKey })
      if (!alive.current || !expandedRef.current.has(path) || tokens.current.get(path) !== token) return
      if (result.missing) {
        forget(path, true)
        const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
        if (expandedRef.current.has(parent)) void load(parent)
        return
      }
      const previous = directoriesRef.current.get(path) ?? []
      const present = new Set(result.children.filter(entry => entry.kind === "directory").map(entry => entry.path))
      for (const entry of previous) if (entry.kind === "directory" && !present.has(entry.path))
        forget(entry.path, false)
      const next = new Map(directoriesRef.current).set(path, result.children)
      directoriesRef.current = next
      setDirectories(next)
    } catch (cause) {
      if (alive.current && expandedRef.current.has(path) && tokens.current.get(path) === token) onError(cause)
    } finally {
      if (alive.current && tokens.current.get(path) === token) setPending(previous => { const next = new Set(previous); next.delete(path); return next })
    }
  }, [client, epoch, tabKey, onError, forget])
  useEffect(() => {
    alive.current = true
    void load("")
    const element = container.current!
    const observer = new ResizeObserver(entries => setHeight(entries[0]?.contentRect.height ?? 400))
    observer.observe(element)
    return () => { alive.current = false; observer.disconnect() }
  }, [load])
  useEffect(() => {
    if (!changes) return
    for (const path of expandedRef.current) if (changes.reset || changes.directories.includes(path)) void load(path)
  }, [changes, load])
  const rows = useMemo(() => {
    const result: Row[] = []
    const visit = (path: string, depth: number) => {
      for (const entry of directories.get(path) ?? []) {
        // Filter only materialized entries; keep directories available for lazy exploration.
        if (entry.kind === "directory" || !filter || entry.path.toLowerCase().includes(filter.toLowerCase())) result.push({ ...entry, depth })
        if (entry.kind === "directory" && expanded.has(entry.path)) visit(entry.path, depth + 1)
      }
    }
    visit("", 0)
    return result
  }, [directories, expanded, filter])
  // Keep horizontal extent based on every expanded row, not just mounted virtual rows.
  const contentWidth = useMemo(() => {
    let measure: ((name: string) => number) | undefined
    try {
      const context = document.createElement("canvas").getContext("2d")
      if (context) {
        context.font = '13.5px "Segoe UI", sans-serif'
        measure = name => context.measureText(name).width
      }
    } catch { /* DOM emulators without canvas use the conservative fallback below. */ }
    let maximum = 0
    for (const row of rows) {
      // Left indent + chevron + icon + two flex gaps + right padding.
      const label = measure ? measure(row.name) : Array.from(row.name).length * 13.5
      maximum = Math.max(maximum, 10 + row.depth * 16 + 14 + 16 + 10 + label + 10)
    }
    return Math.ceil(maximum) + 2
  }, [rows])
  const toggle = (entry: Entry) => {
    if (entry.kind !== "directory") { if (entry.kind === "file") onSelect(entry.path); return }
    const next = new Set(expandedRef.current)
    if (next.has(entry.path)) {
      for (const path of next) if (path === entry.path || path.startsWith(entry.path + "/")) {
        next.delete(path); tokens.current.set(path, (tokens.current.get(path) ?? 0) + 1)
      }
      const nextDirectories = new Map([...directoriesRef.current].filter(([path]) => path !== entry.path && !path.startsWith(entry.path + "/")))
      directoriesRef.current = nextDirectories
      setDirectories(nextDirectories)
      void client.invoke("release", { path: entry.path, epoch, tabKey }).catch(cause => { if (alive.current) onError(cause) })
    } else { next.add(entry.path) }
    expandedRef.current = next; setExpanded(next)
    if (next.has(entry.path)) void load(entry.path)
  }
  const start = Math.max(0, Math.floor(scroll / ROW_HEIGHT) - 8)
  const end = Math.min(rows.length, start + Math.ceil(height / ROW_HEIGHT) + 16)
  const navigate = (index: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, index))
    setFocus(next)
    const element = container.current!
    if (next * ROW_HEIGHT < element.scrollTop) element.scrollTop = next * ROW_HEIGHT
    else if ((next + 1) * ROW_HEIGHT > element.scrollTop + height) element.scrollTop = (next + 1) * ROW_HEIGHT - height
  }
  return <div ref={container} className="of-tree" role="tree" tabIndex={0} aria-label="Cây thư mục"
    aria-activedescendant={rows[focus] ? `of-row-${epoch}-${focus}` : undefined}
    onScroll={event => setScroll(event.currentTarget.scrollTop)} onKeyDown={event => {
      const row = rows[focus]
      if (event.key === "ArrowDown") { event.preventDefault(); navigate(focus + 1) }
      else if (event.key === "ArrowUp") { event.preventDefault(); navigate(focus - 1) }
      else if (event.key === "Home") { event.preventDefault(); navigate(0) }
      else if (event.key === "End") { event.preventDefault(); navigate(rows.length - 1) }
      else if (row && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); toggle(row) }
      else if (row && event.key === "ArrowRight") {
        event.preventDefault()
        if (row.kind === "directory" && !expanded.has(row.path)) toggle(row)
        else navigate(focus + 1)
      } else if (row && event.key === "ArrowLeft") {
        event.preventDefault()
        if (row.kind === "directory" && expanded.has(row.path)) toggle(row)
        else { const parent = row.path.slice(0, row.path.lastIndexOf("/")); const index = rows.findIndex(item => item.path === parent); if (index >= 0) navigate(index) }
      }
    }}>
    {!rows.length && <p className="of-hint">{pending.has("") ? "Đang tải…" : "Thư mục trống"}</p>}
    <div className="of-tree-content" style={{ height: rows.length * ROW_HEIGHT, width: contentWidth, position: "relative" }}>
      {rows.slice(start, end).map((row, offset) => {
        const index = start + offset
        const isDirectory = row.kind === "directory"
        return <div key={row.path} id={`of-row-${epoch}-${index}`} role="treeitem" aria-level={row.depth + 1}
          aria-expanded={isDirectory ? expanded.has(row.path) : undefined} aria-selected={selected === row.path}
          aria-disabled={row.kind === "symlink" || row.kind === "other"}
          className={`of-row${selected === row.path ? " is-selected" : ""}${focus === index ? " is-focused" : ""}`}
          style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT, paddingLeft: 10 + row.depth * 16 }}
          onClick={() => { setFocus(index); container.current?.focus(); toggle(row) }} title={row.path}>
          <span aria-hidden="true" className={`of-chevron${isDirectory && expanded.has(row.path) ? " is-open" : ""}`}>
            {isDirectory && <svg viewBox="0 0 16 16"><path d="m5 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>}
          </span>
          {renderIcon(row.name, isDirectory, expanded.has(row.path), onError)}
          <span className="of-entry-name" data-no-i18n>{row.name}</span>
        </div>
      })}
    </div>
  </div>
}
