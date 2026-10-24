import { useEffect, useState } from "react"
import { McpPanel, type McpPanelRequest, type McpPanelRequestBuffer } from "./panel_mcp.public.js"
// oxlint-disable-next-line import/no-unassigned-import -- workspace-specific presentation
import "./workspace.css"

export type McpServerItem = Readonly<{
  id: string
  name: string
  description?: string
  connected: boolean
}>

export type McpWorkspaceRequest = McpPanelRequest | {
  type: "set_mcp_connection"
  mcpId: string
  connected: boolean
}

export type McpWorkspaceProps = {
  /** Undefined: caller has not supplied data yet, so show real loading skeletons.
   * []: data has loaded and there are no MCP servers (leave the list blank). */
  servers?: readonly McpServerItem[]
  requestBuffer: { push(request: McpWorkspaceRequest): void }
}

/** Only renders caller-owned data; never fetches, owns a Hub, or invents connection status. */
export function McpWorkspace({ servers, requestBuffer }: McpWorkspaceProps) {
  const [createOpen, setCreateOpen] = useState(false)
  const [openedConnectionMenu, setOpenedConnectionMenu] = useState<string | null>(null)
  const loading = servers === undefined
  useEffect(() => {
    if (openedConnectionMenu === null) return
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(".hh-mcp-workspace__connection-control"))
        setOpenedConnectionMenu(null)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenedConnectionMenu(null)
    }
    document.addEventListener("pointerdown", closeOutside)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOutside)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [openedConnectionMenu])
  const formRequests: McpPanelRequestBuffer = { push(request) {
    if (request.type === "dismiss_mcp") { setCreateOpen(false); return }
    requestBuffer.push(request)
    setCreateOpen(false)
  } }

  return <section className="hh-mcp-workspace" aria-label="Quản lý MCP">
    <aside className="hh-mcp-workspace__navigation" aria-label="Điều hướng MCP" aria-busy={loading}>
      {loading ? <div className="hh-mcp-workspace__nav-loading" role="status" aria-label="Đang tải MCP">
        <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--brand"/>
        <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--navigation"/>
      </div> : <>
        <div className="hh-mcp-workspace__brand">Homegrowth Harness</div>
        <div className="hh-mcp-workspace__nav-active">MCP</div>
      </>}
    </aside>
    <main className="hh-mcp-workspace__main" aria-busy={loading}>
      <div className="hh-mcp-workspace__inner">
        {loading ? <div className="hh-mcp-workspace__loading" role="status" aria-label="Đang tải danh sách MCP">
          <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--title"/>
          <div className="hh-mcp-workspace__loading-grid">
            {[0, 1, 2, 3].map(index => <div className="hh-mcp-workspace__loading-row" key={index}>
              <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--icon"/>
              <div className="hh-mcp-workspace__loading-label">
                <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--name"/>
                <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--description"/>
              </div>
              <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--status"/>
            </div>)}
          </div>
        </div> : <>
          <header className="hh-mcp-workspace__header">
            <div>
              <h1>MCP</h1>
              <p>Quản lý các máy chủ MCP của bạn</p>
            </div>
            <button type="button" className="hh-mcp-workspace__add"
              onClick={() => setCreateOpen(true)}>
              <span aria-hidden="true">+</span> Thêm
            </button>
          </header>
          <div className="hh-mcp-workspace__list" aria-label="Danh sách MCP">
            {servers.map(server => <div className="hh-mcp-workspace__item" key={server.id}>
              <span className="hh-mcp-workspace__icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
                  strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m3 12 8.2-8.2a3 3 0 0 1 4.3 4.2l-5.8 5.9"/>
                  <path d="m10 14 5.5-5.5a3 3 0 0 1 4.3 4.2l-8.1 8.1a3 3 0 0 1-4.2 0 3 3 0 0 1 0-4.2l8.1-8.1"/>
                </svg>
              </span>
              <div className="hh-mcp-workspace__details">
                <strong>{server.name}</strong>
                {server.description && <span>{server.description}</span>}
              </div>
              <div className="hh-mcp-workspace__connection-control">
                <button className="hh-mcp-workspace__status-trigger" type="button"
                  aria-haspopup="menu" aria-expanded={openedConnectionMenu === server.id}
                  aria-label={`${server.name}: ${server.connected ? "Đã kết nối" : "Chưa kết nối"}. Tùy chọn kết nối`}
                  onClick={() => setOpenedConnectionMenu(current => current === server.id ? null : server.id)}>
                  <span className="hh-mcp-workspace__status-text">{server.connected ? "Đã kết nối" : "Chưa kết nối"}</span>
                  <span className="hh-mcp-workspace__status-divider" aria-hidden="true"/>
                  <span className="hh-mcp-workspace__status-chevron" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none"
                      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m6 9 6 6 6-6"/>
                    </svg>
                  </span>
                </button>
                {openedConnectionMenu === server.id && <div className="hh-mcp-workspace__connection-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => {
                    setOpenedConnectionMenu(null)
                    requestBuffer.push({ type: "set_mcp_connection", mcpId: server.id, connected: !server.connected })
                  }}>{server.connected ? "Ngắt kết nối" : "Kết nối"}</button>
                </div>}
              </div>
            </div>)}
          </div>
        </>}
      </div>
    </main>
    {createOpen && !loading && <div className="hh-mcp-workspace__scrim"
      onMouseDown={event => { if (event.target === event.currentTarget) setCreateOpen(false) }}>
      <McpPanel requestBuffer={formRequests}/>
    </div>}
  </section>
}
