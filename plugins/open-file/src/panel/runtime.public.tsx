import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createClient, type Client } from "./client.js"
import { Breadcrumb } from "./breadcrumb.js"
import { PanelIcon } from "./icons.js"
import { FileTree } from "./tree.js"
import { FileIcon } from "./file_icon.js"
/** The Public owner loads the shared icon package once, behind a lazy chunk. */
let iconResolver: Promise<(name: string, directory: boolean, expanded: boolean) => string> | undefined
const loadIcons = () => iconResolver ??= import("@hh/file-explorer-icons").then(module => module.resolveVscodeIconsTreeIcon)
import { FileView } from "./runtime.file_view.support_public.js"
import { FileMenu } from "./file_menu.js"
import { useFileNotifications } from "./notifications.js"
import type { Changes, Status, FileContent } from "../protocol.js"
import "./runtime.css"

export function localLink(from: string, target: string): string {
  const parts = from.split("/"); parts.pop()
  const path = decodeURIComponent(target.split(/[?#]/u)[0] ?? "")
  if (!path || path.startsWith("/") || path.includes("\\") || /^[a-z][a-z0-9+.-]*:/iu.test(path)) throw Error("Unsupported local link")
  for (const part of path.split("/")) {
    if (part === "..") { if (!parts.length) throw Error("Link escapes repository"); parts.pop() }
    else if (part && part !== ".") parts.push(part)
  }
  return parts.join("/")
}
class ViewBoundary extends Component<{ children: ReactNode; onError(cause: unknown): void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(cause: unknown, info: ErrorInfo) {
    this.props.onError(normalize_error(cause, { source: "open-file", operation: "render", data: [info] }))
  }
  render() { return this.state.failed ? <p className="of-hint" role="alert">Không thể hoàn thành thao tác</p> : this.props.children }
}
function Panel({ client, base, tabKey, registerRepository }: {
  client: Client; base: string; tabKey: number;
  registerRepository(receive: (value: { repositoryPath: string } | null) => void): () => void
}) {
  const [status, setStatus] = useState<Status | null>(null)
  const [noRepository, setNoRepository] = useState(false)
  const [changes, setChanges] = useState<Changes | null>(null)
  const [selection, setSelection] = useState<string | null>(null)
  const onMissingPath = useCallback((path: string) => {
    setSelection(previous => previous === path || previous?.startsWith(path + "/") ? null : previous)
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
    setChanges(previous => ({ revision: previous?.revision ?? 0, reset: false, directories: [parent] }))
  }, [])
  const { BannerStack, hasError, onError, onCopySuccess } = useFileNotifications({
    isError: is_hh_error, normalizeError: normalize_error,
  })
  const [width, setWidth] = useState(250)
  const [filter, setFilter] = useState("")
  const [treeVisible, setTreeVisible] = useState(true)
  const [source, setSource] = useState(false)
  const [wordWrap, setWordWrap] = useState(false)
  const repositoryRef = useRef<string | null>(null)
  const appliedRefresh = useRef(0)
  useEffect(() => {
    if (document.body?.hasAttribute("data-hh-direct")) {
      if(status) void client.invoke("publish_tab_metadata",{epoch:status.epoch,name:selection?.split("/").pop()??null}).catch(onError)
      return
    }
    const icon = selection ? new URL("file-icon.svg", base) : null
    if (icon) icon.searchParams.set("name", selection!.split("/").pop() ?? selection!)
    window.dispatchEvent(new CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "open-file", tabKey, title: selection?.split("/").pop() ?? "Open File",
      faviconUrl: icon?.href ?? null, loading: false,
    } }))
  }, [selection, base, tabKey, status, client, onError])
  const [loadKey, setLoadKey] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const [fileRefresh, setFileRefresh] = useState(0)
  const generation = useRef(0)
  const live = useRef(true)
  const dragging = useRef<number | null>(null)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    live.current = true
    const direct = document.body?.hasAttribute("data-hh-direct")
    const load = (repositoryPath?: string) => {
      const key = repositoryPath?.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase()
      const force = refresh !== appliedRefresh.current
      appliedRefresh.current = refresh
      if (key && repositoryRef.current === key && !force) return
      const current = ++generation.current
      repositoryRef.current = key ?? null
      setStatus(null); setSelection(null); setChanges(null); setFilter(""); setSource(false)
      setNoRepository(!repositoryPath && !direct)
      if (!repositoryPath && !direct) return
      void (async () => {
        if (repositoryPath) await client.invoke("set_repository", { repositoryPath, force })
        if (current !== generation.current || !live.current) return
        const next = await client.invoke<Status | null>("status")
        if (current !== generation.current || !live.current) return
        setStatus(next); setNoRepository(next === null); setLoadKey(value => value + 1)
      })().catch(cause => { if (live.current && current === generation.current) { repositoryRef.current = null; onError(cause) } })
    }
    const events = direct ? new EventSource(new URL("repository-events",base)) : undefined
    if (events) events.onmessage = () => load()
    const unregister = direct ? undefined : registerRepository(value => load(value?.repositoryPath))
    return () => { live.current = false; ++generation.current; unregister?.(); events?.close() }
  }, [client, refresh, onError, registerRepository, base])
  useEffect(() => {
    if (!status) return
    let active = true
    let since = status.revision
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await client.invoke<Changes>("changes", { epoch: status.epoch, since })
        if (!active) return
        since = next.revision
        if (next.reset || next.directories.length) setChanges(next)
        timer = setTimeout(() => { void poll() }, 1000)
      } catch (cause) { if (active) onError(cause) }
    }
    void poll()
    return () => { active = false; if (timer) clearTimeout(timer) }
  }, [client, status, onError])
  const toggleWordWrap = useCallback(() => setWordWrap(value => !value), [])
  const resize = (value: number) => setWidth(Math.max(240, Math.min(value, (body.current?.clientWidth ?? 800) - 180)))
  return <div className="of-panel">
    <header className="of-toolbar">
      <Breadcrumb className="of-repo" path={status ? selection ? status.path.replace(/[\\/]$/u, "") + "/" + selection : status.path : "Open File"}
        fileIcon={selection ? <FileIcon name={selection.split("/").pop() ?? selection} onError={onError} loadIcons={loadIcons}/> : undefined}/>
      {selection && /\.(md|markdown|mdown|mkd)$/iu.test(selection) &&
        <button className="of-source-toggle" onClick={() => setSource(value => !value)}>{source ? "Xem trước" : "Mã nguồn"}</button>}
      <FileMenu key={`${status?.epoch}:${selection ?? ""}`} path={status ? selection ? status.path.replace(/[\\/]$/u, "") + (status.path.includes("\\") ? "\\" + selection.replace(/\//gu, "\\") : "/" + selection) : status.path : ""}
        onRefresh={() => selection ? setFileRefresh(value => value + 1) : setRefresh(value => value + 1)}
        onCopy={status && selection ? async () => {
          const current = generation.current
          const file = await client.invoke<FileContent>("file", { epoch: status.epoch, path: selection, tabKey })
          if (current !== generation.current || !live.current) throw Error("File đã thay đổi trước khi sao chép")
          if (file.kind !== "text") throw Error("Selected file cannot be copied as text")
          await navigator.clipboard.writeText(file.content ?? "")
        } : undefined} onError={onError} onCopySuccess={onCopySuccess}/>
      <button className="of-tree-toggle" type="button" aria-label={treeVisible ? "Ẩn cây thư mục" : "Hiện cây thư mục"}
        title={treeVisible ? "Ẩn cây thư mục" : "Hiện cây thư mục"} aria-pressed={treeVisible}
        onClick={() => setTreeVisible(value => !value)}>
        <PanelIcon name={treeVisible ? "panel-left-close" : "panel-left-open"} size={18}/>
      </button>
    </header>
    {BannerStack}
    {!status ? <p className="of-hint" role="status">{noRepository ? "Chưa chọn repository" : hasError ? "Không thể hoàn thành thao tác" : "Đang tải…"}</p> :
      <div className="of-body" data-tree-visible={treeVisible} ref={body} style={{ "--of-tree-width": `${width}px` } as React.CSSProperties}>
        <ViewBoundary key={`view-${loadKey}-${selection ?? ""}`} onError={onError}>
          {selection ? <FileView key={`${loadKey}-${selection}`} client={client} epoch={status.epoch} path={selection} tabKey={tabKey} repositoryPath={status.path}
            changes={changes} refreshToken={fileRefresh} source={source} wordWrap={wordWrap} onToggleWordWrap={toggleWordWrap} onError={onError} onMissing={onMissingPath} onNavigate={target => {
              try { setSelection(localLink(selection, target)); setSource(false) } catch (cause) { onError(cause) }
            }} /> : <section className="of-empty" data-view-id="open-file.content"><span aria-hidden="true"><PanelIcon name="file" size={34}/></span><p>Chọn một file để xem nội dung</p></section>}
        </ViewBoundary>
        <div className="of-divider" role="separator" tabIndex={0} aria-label="Đổi độ rộng cây thư mục" aria-orientation="vertical"
          aria-valuemin={240} aria-valuemax={Math.max(240, (body.current?.clientWidth ?? 800) - 180)} aria-valuenow={Math.round(width)}
          onPointerDown={event => { dragging.current = event.pointerId; event.currentTarget.setPointerCapture(event.pointerId) }}
          onPointerMove={event => { if (dragging.current === event.pointerId && body.current) resize(body.current.getBoundingClientRect().right - event.clientX) }}
          onPointerUp={() => { dragging.current = null }} onPointerCancel={() => { dragging.current = null }}
          onKeyDown={event => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); resize(width + (event.key === "ArrowLeft" ? 20 : -20)) } }} />
        <aside className="of-explorer" data-view-id="open-file.explorer">
          <label className="of-filter"><PanelIcon name="search"/><input type="search" placeholder="Filter files..." aria-label="Filter loaded files" value={filter} onChange={event => setFilter(event.target.value)}/></label>
          <FileTree key={loadKey} client={client} status={status} tabKey={tabKey} changes={changes} selected={selection}
            renderIcon={(name, directory, expanded, onError) =>
              <FileIcon name={name} directory={directory} expanded={expanded} onError={onError} loadIcons={loadIcons}/>}
            onSelect={path => { setSelection(path); setSource(false) }} onMissing={onMissingPath} onError={onError} filter={filter} />
        </aside>
      </div>}
  </div>
}
function PanelTabs({ base }: { base: string }) {
  // The owner map is authoritative synchronously. Async/rapid Host commands
  // must not allocate page clients inside React state updater functions.
  const ownerRef = useRef<Map<number, Client> | null>(null)
  if (!ownerRef.current) ownerRef.current = new Map([[0, createClient(base, normalize_error)]])
  const owned = ownerRef.current
  const [pageKeys, setPageKeys] = useState<number[]>([0])
  const [activeKey, setActiveKey] = useState(0)
  const repositoryRef = useRef<{ repositoryPath: string } | null | undefined>(undefined)
  const listeners = useRef(new Set<(value: { repositoryPath: string } | null) => void>())
  const registerRepository = useCallback((receive: (value: { repositoryPath: string } | null) => void) => {
    listeners.current.add(receive)
    if (repositoryRef.current !== undefined) receive(repositoryRef.current)
    return () => { listeners.current.delete(receive) }
  }, [])
  useLayoutEffect(() => {
    if (document.body?.hasAttribute("data-hh-direct")) return () => {
      for (const client of owned.values()) client.dispose()
      owned.clear()
      listeners.current.clear()
    }
    const received = (value: { repositoryPath: string } | null) => {
      repositoryRef.current = value
      for (const listener of listeners.current) listener(value)
    }
    const command = (event: Event) => {
      const detail = (event as CustomEvent<{ extensionId: string; tabKey: number; action: string }>).detail
      if (!detail || detail.extensionId !== "open-file" ||
        !Number.isSafeInteger(detail.tabKey) || detail.tabKey < 1) return
      if (detail.action === "close") {
        // X disposes ONLY this page, including its pending reads and local
        // watcher/UI state. Host owns final extension teardown.
        const closing = owned.get(detail.tabKey)
        if (closing) {
          owned.delete(detail.tabKey)
          void closing.invoke("release_tab", { tabKey: detail.tabKey })
            .catch(() => undefined).finally(() => closing.dispose())
          setPageKeys([...owned.keys()])
        }
        setActiveKey(current => current === detail.tabKey ? 0 : current)
        return
      }
      if (detail.action !== "open" && detail.action !== "activate") return
      if (!owned.has(detail.tabKey)) {
        // Tab 0 is only a standalone/first-paint placeholder. Release it when
        // the first keyed Host activation arrives, never on later tab switches.
        const placeholder = owned.size === 1 ? owned.get(0) : undefined
        if (placeholder) {
          owned.delete(0)
          void placeholder.invoke("release_tab", { tabKey: 0 })
            .catch(() => undefined).finally(() => placeholder.dispose())
        }
        owned.set(detail.tabKey, createClient(base, normalize_error))
        setPageKeys([...owned.keys()])
      }
      setActiveKey(detail.tabKey)
    }
    window.addEventListener("hh:extension-tab-command", command)
    const unregister = window.hostViewRegistry?.registerBuffer("open-file", received)
    // embedded.runtime.js loads after the Host's first activation. Ask for
    // the authoritative selected key only AFTER the handler exists.
    window.hostViewRegistry?.activateTabs?.("open-file")
    return () => {
      unregister?.()
      window.removeEventListener("hh:extension-tab-command", command)
      for (const client of owned.values()) client.dispose()
      owned.clear()
      listeners.current.clear()
    }
  }, [base])
  return <div className="of-tabs">
    {pageKeys.map(key => <div key={key} className="of-tab-instance" hidden={key !== activeKey}
      inert={key !== activeKey}>
      <Panel client={owned.get(key)!} base={base} tabKey={key} registerRepository={registerRepository}/>
    </div>)}
  </div>
}
window.hhOpenFileRuntime = {
  mount(element, base) {
    const root = createRoot(element)
    // Host owns this view at mount time. Finish the first React commit (and
    // registerBuffer/activateTabs in its layout effect) before returning so a
    // rapid switch/X cannot revoke ownership ahead of a deferred commit.
    flushSync(() => root.render(<PanelTabs base={base} />))
    return () => { root.unmount() }
  },
}
