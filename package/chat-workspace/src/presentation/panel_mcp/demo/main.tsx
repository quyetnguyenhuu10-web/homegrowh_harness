import { useState } from "react"
import { createRoot } from "react-dom/client"
import { McpPanel, type McpPanelRequest } from "../panel_mcp.public.js"
// oxlint-disable-next-line import/no-unassigned-import -- independent MCP demo stylesheet
import "./styles.css"

function McpDemo() {
  const [open, setOpen] = useState(true)
  const [lastRequest, setLastRequest] = useState<McpPanelRequest | null>(null)
  const requestBuffer = {
    push(request: McpPanelRequest) {
      setLastRequest(request)
      if (request.type === "dismiss_mcp") setOpen(false)
    },
  }

  return <div className="hh-mcp-demo">
    <header className="hh-mcp-demo__bar">
      <span className="hh-mcp-demo__brand"><span className="hh-mcp-demo__mark">H</span> Homegrowth Harness</span>
      <span className="hh-mcp-demo__tag">Bảng MCP · Bản xem trước trên web</span>
    </header>
    <main className="hh-mcp-demo__content">
      <div className="hh-mcp-demo__sidebar">
        <span className="hh-mcp-demo__side-label">Dự án</span>
        <span className="hh-mcp-demo__side-item is-selected">homegrowh_harness</span>
        <span className="hh-mcp-demo__side-item">Cuộc trò chuyện mới</span>
        <span className="hh-mcp-demo__side-item">MCP</span>
      </div>
      <div className="hh-mcp-demo__workspace">
        <h1>Homegrowth Harness</h1>
        <p>Bản xem trước độc lập cho bảng thêm máy chủ MCP.</p>
        <button type="button" onClick={() => setOpen(true)}>Mở bảng MCP</button>
      </div>
    </main>

    {open && <div className="hh-mcp-demo__overlay">
      <McpPanel requestBuffer={requestBuffer}/>
    </div>}

    {lastRequest?.type === "create_mcp" && <aside className="hh-mcp-demo__request" aria-live="polite">
      <div className="hh-mcp-demo__request-heading">
        <strong>Yêu cầu từ bảng MCP</strong>
        <button type="button" aria-label="Ẩn yêu cầu" onClick={() => setLastRequest(null)}>×</button>
      </div>
      <p>Demo chỉ nhận dữ liệu. Chưa kết nối MCP hay Message Hub.</p>
      <pre>{JSON.stringify(lastRequest, null, 2)}</pre>
    </aside>}
  </div>
}

const root = document.getElementById("root")
if (!root) throw new Error("MCP demo root is missing")
createRoot(root).render(<McpDemo/>)
