import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { FolderExplorerEntry } from "./types.contract.js";
import type { ResolveFileIcon } from "../presentation_contract.contract.js";
import "./readonly_folder_explorer.css"

// Small standalone fallback; the caller supplies its own theme (e.g. VS Code).
// The SDK never loads an application's icon package.
const folderIcon = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#d4a44a" d="M2 5a2 2 0 0 1 2-2h6l2 2h8a2 2 0 0 1 2 2v13H2z"/></svg>')
const documentIcon = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#91a3b8" d="M5 2h10l5 5v15H5z"/><path fill="#f4f7fa" d="M15 2v6h5"/></svg>')
export const defaultFileIcon: ResolveFileIcon = (_name, directory) => directory ? folderIcon : documentIcon

type Node = FolderExplorerEntry & { open?: boolean; loaded?: boolean; loading?: boolean; error?: string; children?: Node[] }
type Row = { node: Node; level: number }
const ROW_HEIGHT = 26
const OVERSCAN = 6

function nameOf(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path
}
export function updateNode(nodes: Node[], path: string, change: (node: Node) => Node): Node[] {
  return nodes.map(node => {
    if (node.path === path) return change(node)
    if (!node.children?.length) return node
    const children = updateNode(node.children, path, change)
    return children.every((child, index) => child === node.children?.[index]) ? node : { ...node, children }
  })
}
export function flatten(nodes: Node[]): Row[] {
  const result: Row[] = []
  const visit = (node: Node, level: number) => {
    result.push({ node, level })
    if (node.open) for (const child of node.children ?? []) visit(child, level + 1)
  }
  for (const node of nodes) visit(node, 0)
  return result
}

/** Selected folders stay live on the left while the explorer loads only opened nodes. */
export function ReadonlyFolderPicker({ initialRoot, selected, listDirectory, onToggle, watchChange,
  resolveFileIcon = defaultFileIcon, error, disabled = false }: {
  initialRoot: string
  selected: readonly string[]
  listDirectory: (path: string) => Promise<FolderExplorerEntry[]>
  onToggle: (path: string) => void
  watchChange?: { directories: (string | null)[]; revision: number }
  error?: string
  disabled?: boolean
  resolveFileIcon?: ResolveFileIcon
}) {
  return <div className="readonly-folder-layout">
    <section className="readonly-folder-layout__selected" aria-label="Danh sách thư mục chỉ đọc">
      <div className="readonly-folder-layout__heading">Thư mục đã chọn <span>{selected.length}</span></div>
      <div className="readonly-folder-layout__list">
        {selected.length === 0 && <p className="readonly-folder-layout__empty">Chọn thư mục bằng dấu tick ở Explorer.</p>}
        {selected.map(path => <div className="readonly-folder-layout__entry" key={path} title={path}>
          <button type="button" className="readonly-folder-layout__remove" disabled={disabled}
            title={"Bỏ " + path} aria-label={"Bỏ thư mục " + path} onClick={() => onToggle(path)}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9"/>
              <path d="M8 12h8"/>
            </svg>
          </button>
          <img src={resolveFileIcon(nameOf(path), true, false)}
            alt="" aria-hidden="true" draggable={false}/>
          <span>{path}</span>
        </div>)}
      </div>
      {error && <div className="readonly-folder-layout__error" role="alert">{error}</div>}
    </section>
    <section className="readonly-folder-layout__browse" aria-label="Explorer thư mục">
      <div className="readonly-folder-layout__heading">Explorer</div>
      <ReadonlyFolderExplorer initialRoot={initialRoot} selected={selected}
        listDirectory={listDirectory} watchChange={watchChange} resolveFileIcon={resolveFileIcon}
        onToggle={disabled ? () => undefined : onToggle}/>
    </section>
  </div>
}

/** Same virtual row size, indentation, VS Code icons and lazy release semantics as GitHub Explorer. */
export function ReadonlyFolderExplorer({ initialRoot, selected, listDirectory, onToggle, watchChange,
  resolveFileIcon = defaultFileIcon }: {
  initialRoot: string
  selected: readonly string[]
  listDirectory: (path: string) => Promise<FolderExplorerEntry[]>
  onToggle: (path: string) => void
  watchChange?: { directories: (string | null)[]; revision: number }
  resolveFileIcon?: ResolveFileIcon
}) {
  const [tree, setTree] = useState<Node[]>([])
  const currentTree = useRef<Node[]>(tree)
  currentTree.current = tree
  const [height, setHeight] = useState(270)
  const [scrollTop, setScrollTop] = useState(0)
  const viewport = useRef<HTMLDivElement>(null)
  const requests = useRef(new Map<string, number>())
  const serial = useRef(0)
  const generation = useRef(0)
  const selectedPaths = useMemo(() => new Set(selected.map(path => path.toLowerCase())), [selected])

  const load = useCallback((path: string, epoch: number) => {
    const token = ++serial.current
    requests.current.set(path, token)
    setTree(current => updateNode(current, path, node => ({ ...node, loading: true, error: undefined })))
    void listDirectory(path).then(children => {
      if (generation.current !== epoch || requests.current.get(path) !== token) return
      requests.current.delete(path)
      setTree(current => updateNode(current, path, node => ({
        ...node, loading: false, loaded: true,
        children: children.map(child => {
          const previous = node.children?.find(item => item.path.toLowerCase() === child.path.toLowerCase())
          return previous ? { ...previous, ...child } : { ...child, open: false, loaded: false }
        }),
      })))
      return undefined
    }).catch(cause => {
      if (generation.current !== epoch || requests.current.get(path) !== token) return
      requests.current.delete(path)
      setTree(current => updateNode(current, path, node => ({
        ...node, loading: false, error: cause instanceof Error ? cause.message : String(cause),
      })))
    })
  }, [listDirectory])

  useEffect(() => {
    const epoch = ++generation.current
    requests.current.clear()
    setScrollTop(0)
    if (viewport.current) viewport.current.scrollTop = 0
    setTree(initialRoot ? [{ name: nameOf(initialRoot), path: initialRoot, type: "directory", open: true }] : [])
    if (initialRoot) load(initialRoot, epoch)
    return () => { generation.current++; requests.current.clear() }
  }, [initialRoot, load])

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const measure = () => setHeight(element.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const toggleOpen = useCallback((item: Node) => {
    if (item.type !== "directory") return
    if (item.open) {
      const prefix = item.path.replace(/[\\/]+$/, "") + (item.path.includes("\\") ? "\\" : "/")
      for (const path of requests.current.keys()) {
        if (path === item.path || path.startsWith(prefix)) requests.current.delete(path)
      }
      setTree(current => updateNode(current, item.path, node => ({
        ...node, open: false, loaded: false, loading: false, children: [],
      })))
    } else {
      setTree(current => updateNode(current, item.path, node => ({ ...node, open: true })))
      if (!item.loaded) load(item.path, generation.current)
    }
  }, [load])

  useEffect(() => {
    if (!watchChange) return
    const changed = watchChange.directories.map(path => path?.toLowerCase())
    const dirs = flatten(currentTree.current).filter(({ node }) => node.type === "directory"
      && node.open && node.loaded && !node.loading
      && (changed.includes(undefined) || changed.includes(node.path.toLowerCase())))
    for (const { node } of dirs) load(node.path, generation.current)
  }, [watchChange?.revision, load])

  const rows = useMemo(() => flatten(tree), [tree])
  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const end = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN)
  return <div className="readonly-explorer">
    <div className="readonly-explorer__tree" ref={viewport} role="tree" aria-label="Cây thư mục chỉ đọc"
      onScroll={event => setScrollTop(event.currentTarget.scrollTop)}>
      <div className="readonly-explorer__space" style={{ height: rows.length * ROW_HEIGHT }}>
        {rows.slice(start, end).map(({ node, level }, index) => {
          const checked = selectedPaths.has(node.path.toLowerCase())
          return <div className="readonly-explorer__row" role="treeitem" key={node.path}
            aria-level={level + 1} aria-expanded={node.type === "directory" ? !!node.open : undefined}
            aria-selected={checked} title={node.path}
            style={{ top: (start + index) * ROW_HEIGHT, paddingLeft: 10 + level * 16 }}>
            <button type="button" className={"readonly-explorer__chevron" + (node.open ? " is-open" : "")}
              aria-label={(node.open ? "Thu gọn " : "Mở ") + node.name}
              disabled={node.type !== "directory"} onClick={() => toggleOpen(node)}>
              {node.type === "directory" && <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="m5 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6"
                  strokeLinecap="round" strokeLinejoin="round"/></svg>}
            </button>
            {node.type === "directory" && <input type="checkbox" aria-label={"Chỉ đọc " + node.path}
              checked={checked} onChange={() => onToggle(node.path)}/>}
            <button type="button" className="readonly-explorer__label" disabled={node.type !== "directory"}
              onClick={() => toggleOpen(node)}>
              <img src={resolveFileIcon(node.name, node.type === "directory", !!node.open)}
                alt="" aria-hidden="true" draggable={false}/>
              <span>{node.name}</span>
            </button>
            {node.loading && <span className="readonly-explorer__loading" aria-label="Đang tải">…</span>}
            {node.error && <span className="readonly-explorer__error" title={node.error}>!</span>}
          </div>
        })}
      </div>
    </div>
    {tree[0]?.error && <div className="readonly-explorer__message" role="alert">{tree[0].error}</div>}
  </div>
}
