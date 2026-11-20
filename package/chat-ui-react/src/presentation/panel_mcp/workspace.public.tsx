import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
import { McpPanel } from "./panel_mcp.js";
// oxlint-disable-next-line import/no-unassigned-import -- workspace-specific presentation
import type { McpPanelRequestBuffer } from "./panel_mcp.contract.js";
// oxlint-disable-next-line import/no-unassigned-import -- workspace-specific presentation
import "./workspace.css"
import type { McpWorkspaceProps } from "./workspace.contract.js";


export type { McpServerItem } from "./workspace.contract.js";

export type { McpWorkspaceRequest } from "./workspace.contract.js";

export type { McpWorkspaceProps } from "./workspace.contract.js";

/** Only renders caller-owned data; never fetches, owns a Hub, or invents connection status. */
export function McpWorkspace({ servers, pendingConnections, requestBuffer, hostSlots }: McpWorkspaceProps) {
  const { t } = useLocale()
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

  const navigation = <>
      {loading ? <div className="hh-mcp-workspace__nav-loading" role="status" aria-label={t("mcp.loading")}>
        <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--brand"/>
        <span className="hh-mcp-workspace__bone hh-mcp-workspace__bone--navigation"/>
      </div> : <>
        <div className="hh-mcp-workspace__brand">Homegrowth Harness</div>
        <div className="hh-mcp-workspace__nav-active">{t("mcp.title")}</div>
      </>}
    </>
  const main = <>
      <div className="hh-mcp-workspace__inner">
        {loading ? <div className="hh-mcp-workspace__loading" role="status" aria-label={t("mcp.loadingList")}>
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
              <h1>{t("mcp.title")}</h1>
              <p>{t("mcp.description")}</p>
            </div>
            <button type="button" className="hh-mcp-workspace__add"
              onClick={() => setCreateOpen(true)}>
              <span aria-hidden="true">+</span> {t("mcp.add")}
            </button>
          </header>
          <div className="hh-mcp-workspace__list" aria-label={t("mcp.list")}>
            {servers.map(server => {
              const pending = pendingConnections?.get(server.id)
              const status = pending === undefined
                ? (server.connected ? t("mcp.connected") : t("mcp.disconnected"))
                : (pending ? t("mcp.connecting") : t("mcp.disconnecting"))
              return <div className="hh-mcp-workspace__item" key={server.id}>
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
                <button className="hh-mcp-workspace__status-trigger" type="button" disabled={pending !== undefined}
                  aria-haspopup="menu" aria-expanded={openedConnectionMenu === server.id}
                  aria-label={`${server.name}: ${status}. ${t("mcp.connectionOptions")}`}
                  onClick={() => setOpenedConnectionMenu(current => current === server.id ? null : server.id)}>
                  <span className="hh-mcp-workspace__status-text">{status}{pending !== undefined &&
                    <span className="hh-mcp-workspace__pending-dots" aria-hidden="true">
                      <span>.</span><span>.</span><span>.</span>
                    </span>}</span>
                  <span className="hh-mcp-workspace__status-divider" aria-hidden="true"/>
                  <span className="hh-mcp-workspace__status-chevron" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none"
                      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m6 9 6 6 6-6"/>
                    </svg>
                  </span>
                </button>
                {pending === undefined && openedConnectionMenu === server.id && <div className="hh-mcp-workspace__connection-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => {
                    setOpenedConnectionMenu(null)
                    requestBuffer.push({ type: "set_mcp_connection", mcpId: server.id, connected: !server.connected })
                  }}>{server.connected ? t("mcp.disconnect") : t("mcp.connect")}</button>
                </div>}
              </div>
            </div>
            })}
          </div>
        </>}
      </div>
    </>
  const overlay = createOpen && !loading && <div className="hh-mcp-workspace__scrim"
      onMouseDown={event => { if (event.target === event.currentTarget) setCreateOpen(false) }}>
      <McpPanel requestBuffer={formRequests}/>
    </div>
  if (hostSlots) {
    const target = (id: string) => {
      const found = typeof document === "undefined" ? null : document.getElementById(id)
      if (!found) throw new Error(`Missing Host MCP panel: ${id}`)
      return found
    }
    return <>
      {createPortal(navigation, target(hostSlots.navigation))}
      {createPortal(main, target(hostSlots.main))}
      {overlay && createPortal(overlay, target(hostSlots.overlay))}
    </>
  }
  return <section className="hh-mcp-workspace" aria-label={t("mcp.manage")}>
    <aside className="hh-mcp-workspace__navigation" aria-label={t("mcp.navigation")} aria-busy={loading}>
      {navigation}
    </aside>
    <main className="hh-mcp-workspace__main" aria-busy={loading}>{main}</main>
    {overlay}
  </section>
}
