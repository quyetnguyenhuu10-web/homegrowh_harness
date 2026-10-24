import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { createPortal } from "react-dom"
import { McpWorkspace, type McpServerItem, type McpWorkspaceRequest } from "../../../../package/chat-workspace/src/presentation/panel_mcp/workspace.public.js"
// oxlint-disable-next-line import/no-unassigned-import -- web preview decorations are separate from production styles
import "./controls.css"

function isMcpServer(value: unknown): value is McpServerItem {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
    && "name" in value && typeof value.name === "string"
    && "connected" in value && typeof value.connected === "boolean"
    && (!("description" in value) || typeof value.description === "string")
}

/** The demo is the caller: it owns loading, list mutations and outward requests. */
function PreviewControls() {
  const [section, setSection] = useState<"home" | "mcp">("home")
  const [layout, setLayout] = useState<HTMLElement | null>(null)
  const [servers, setServers] = useState<readonly McpServerItem[] | undefined>(undefined)
  const [request, setRequest] = useState<McpWorkspaceRequest | null>(null)
  const loadingStarted = useRef(false)

  useEffect(() => {
    const findLayout = () => {
      setLayout(document.querySelector<HTMLElement>(".hh-chat-layout"))
    }
    findLayout()
    const observer = new MutationObserver(findLayout)
    observer.observe(document.getElementById("root") ?? document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    document.documentElement.dataset.previewSection = section
    const navigate = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return
      if (event.target.closest(".hh-app-rail__home")) setSection("home")
      else if (event.target.closest(".hh-app-rail__mcp")) setSection("mcp")
    }
    document.addEventListener("click", navigate)
    return () => {
      document.removeEventListener("click", navigate)
    }
  }, [section])

  useEffect(() => {
    if (section !== "mcp" || loadingStarted.current) return
    loadingStarted.current = true
    // No fake skeleton delay: undefined stays loading until the caller's async data arrives.
    void fetch("./mcp-samples.json").then(async response => {
      if (!response.ok) throw new Error("Cannot fetch demo MCP catalog")
      const data: unknown = await response.json()
      if (!Array.isArray(data) || !data.every(isMcpServer)) throw new Error("Invalid demo MCP catalog")
      setServers(new URLSearchParams(window.location.search).get("mcp") === "empty" ? [] : data)
      return undefined
    }).catch(cause => {
      console.error("MCP preview catalog loading failed", cause)
      setServers([])
      return undefined
    })
  }, [section])

  const requestBuffer = { push(value: McpWorkspaceRequest) {
    setRequest(value)
    if (value.type === "create_mcp") setServers(current => [...(current ?? []), {
      id: crypto.randomUUID(), name: value.name, description: value.description, connected: false,
    }])
    if (value.type === "set_mcp_connection") setServers(current => current?.map(server =>
      server.id === value.mcpId ? { ...server, connected: value.connected } : server))
  } }

  return <>
    <div className="hh-production-preview__label" aria-label="Bản demo với dữ liệu mô phỏng">
      <span className="hh-production-preview__dot"/>BẢN DEMO · DỮ LIỆU MÔ PHỎNG
    </div>
    {section === "mcp" && layout && createPortal(
      <div className="hh-production-preview__workspace">
        <McpWorkspace servers={servers} requestBuffer={requestBuffer}/>
      </div>, layout)}
    {request?.type === "create_mcp" && section === "mcp" && <aside className="hh-production-preview__request" aria-live="polite">
      <header>
        <strong>Request MCP mô phỏng</strong>
        <button type="button" onClick={() => setRequest(null)} aria-label="Đóng kết quả">×</button>
      </header>
      <p>Yêu cầu chỉ được xử lý trong demo. Chưa kết nối MCP thật.</p>
      <pre>{JSON.stringify(request, null, 2)}</pre>
    </aside>}
  </>
}

const root = document.createElement("div")
root.id = "hh-production-web-controls"
document.body.append(root)
createRoot(root).render(<PreviewControls/>)
