import { useId, useState, type FormEvent } from "react"
// oxlint-disable-next-line import/no-unassigned-import -- panel styling belongs to this public component
import "./styles.css"

export type McpConnectionKind = "server_url" | "tunnel" | "stdio"
export type McpAuthentication = "none"
export type McpProtocolVersion = "2025-11-25" | "2026-07-28"
export type McpConnection = { kind: "server_url"; url: string }
  | { kind: "tunnel"; tunnelId: string; endpointUrlTemplate: string }
  | { kind: "stdio"; command: string; args: string[]; cwd?: string; env?: Record<string, string> }

export type McpPanelRequest =
  | { type: "create_mcp"; name: string; description: string;
      connection: McpConnection; authentication: McpAuthentication;
      protocolVersion: McpProtocolVersion }
  | { type: "dismiss_mcp" }

/** The caller owns the request sink, its lifetime and any subsequent MCP operation. */
export type McpPanelRequestBuffer = { push(request: McpPanelRequest): void }

export type McpPanelProps = {
  requestBuffer: McpPanelRequestBuffer
}

/** Independent, presentation-only MCP creation form. No Hub, persistence or server calls. */
export function McpPanel({ requestBuffer }: McpPanelProps) {
  const id = useId()
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [kind, setKind] = useState<McpConnectionKind>("server_url")
  const [serverUrl, setServerUrl] = useState("")
  const [tunnelId, setTunnelId] = useState("")
  const [endpointUrlTemplate, setEndpointUrlTemplate] = useState("")
  const [command, setCommand] = useState("")
  const [argumentsText, setArgumentsText] = useState("")
  const [environmentText, setEnvironmentText] = useState("")
  const [formError, setFormError] = useState("")
  const [protocolVersion, setProtocolVersion] = useState<McpProtocolVersion>("2025-11-25")
  const tunnelIdValid = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(tunnelId.trim())

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) return
    let connection: McpConnection
    if (kind === "stdio") {
      if (!command.trim()) return
      const envEntries: [string, string][] = []
      const keys = new Set<string>()
      for (const line of environmentText.split(/\r?\n/).filter(value => value.trim())) {
        const equals = line.indexOf("=")
        const key = line.slice(0, equals).trim()
        if (equals < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
          || ["__proto__", "constructor", "prototype"].includes(key) || keys.has(key)) {
          setFormError("Biến môi trường phải có dạng KEY=value, mỗi dòng một biến và không trùng tên.")
          return
        }
        keys.add(key)
        envEntries.push([key, line.slice(equals + 1)])
      }
      connection = { kind: "stdio", command: command.trim(),
        args: argumentsText.split(/\r?\n/).map(arg => arg.trim()).filter(Boolean),
        ...(envEntries.length ? { env: Object.fromEntries(envEntries) } : {}) }
    } else if (kind === "tunnel") {
      if (!tunnelIdValid) {
        setFormError("ID chỉ được chứa chữ, số, dấu gạch ngang, gạch dưới hoặc dấu chấm.")
        return
      }
      if (!/^https:\/\/[^\s?#@]+\/[^{]*\{tunnel_id\}[^{}]*$/.test(endpointUrlTemplate.trim())
        || endpointUrlTemplate.trim().split("{tunnel_id}").length !== 2) {
        setFormError("Cần URL HTTPS MCP có một vị trí {tunnel_id} trong đường dẫn.")
        return
      }
      connection = { kind: "tunnel", tunnelId: tunnelId.trim(),
        endpointUrlTemplate: endpointUrlTemplate.trim() }
    } else {
      if (!serverUrl.trim()) return
      connection = { kind: "server_url", url: serverUrl.trim() }
    }
    setFormError("")
    requestBuffer.push({
      type: "create_mcp", name: trimmedName, description: description.trim(),
      connection, authentication: "none", protocolVersion,
    })
  }

  return <section className="hh-panel-mcp" role="dialog" aria-modal="true"
    aria-labelledby={`${id}-title`}>
    <header className="hh-panel-mcp__header">
      <h2 id={`${id}-title`}>Thêm máy chủ MCP tùy chỉnh</h2>
      <button type="button" className="hh-panel-mcp__close" aria-label="Đóng"
        onClick={() => requestBuffer.push({ type: "dismiss_mcp" })}>
        <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none"
          stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="m5 5 14 14M19 5 5 19"/>
        </svg>
      </button>
    </header>

    <form className="hh-panel-mcp__form" onSubmit={submit}>
      <div className="hh-panel-mcp__fields">
        <div className="hh-panel-mcp__field">
          <label htmlFor={`${id}-name`}>Tên</label>
          <input id={`${id}-name`} autoFocus required maxLength={120}
            placeholder="Tên máy chủ MCP" value={name}
            onChange={event => setName(event.currentTarget.value)}/>
        </div>

        <div className="hh-panel-mcp__field">
          <label htmlFor={`${id}-description`}>Mô tả <span>(không bắt buộc)</span></label>
          <input id={`${id}-description`} placeholder="Mô tả ngắn về máy chủ MCP"
            value={description} onChange={event => setDescription(event.currentTarget.value)}/>
        </div>

        <fieldset className="hh-panel-mcp__connection">
          <legend>Kết nối</legend>
          <div className="hh-panel-mcp__tabs" role="tablist" aria-label="Kết nối">
            <button type="button" role="tab" aria-selected={kind === "server_url"}
              className={kind === "server_url" ? "is-active" : ""}
              onClick={() => { setKind("server_url"); setFormError("") }}>URL máy chủ</button>
            <button type="button" role="tab" aria-selected={kind === "tunnel"}
              className={kind === "tunnel" ? "is-active" : ""}
              onClick={() => { setKind("tunnel"); setFormError("") }}>Đường hầm</button>
            <button type="button" role="tab" aria-selected={kind === "stdio"}
              className={kind === "stdio" ? "is-active" : ""}
              onClick={() => { setKind("stdio"); setFormError("") }}>Tiến trình cục bộ (stdio)</button>
          </div>
          {kind === "stdio" ? <div className="hh-panel-mcp__stdio-fields">
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-command`}>Command <span>(bắt buộc)</span></label>
              <input id={`${id}-command`} required value={command}
                placeholder="C:\\path\\to\\mcp-server.exe hoặc lệnh trên PATH"
                onChange={event => setCommand(event.currentTarget.value)}/>
            </div>
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-args`}>Arguments <span>(mỗi dòng một đối số)</span></label>
              <textarea id={`${id}-args`} rows={2} value={argumentsText}
                placeholder={"--config\nC:\\path with spaces\\config.json"}
                onChange={event => setArgumentsText(event.currentTarget.value)}/>
            </div>
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-env`}>Environment <span>(KEY=value, mỗi dòng một biến)</span></label>
              <textarea id={`${id}-env`} rows={2} value={environmentText}
                placeholder="EXAMPLE_KEY=value"
                onChange={event => { setEnvironmentText(event.currentTarget.value); setFormError("") }}/>
              <span className="hh-panel-mcp__hint">Biến môi trường được lưu trong mcp.toml dưới dạng văn bản thuần.</span>
            </div>
          </div> : kind === "tunnel" ? <div className="hh-panel-mcp__stdio-fields">
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-tunnel-id`}>Tunnel ID</label>
              <input id={`${id}-tunnel-id`} required spellCheck={false}
                placeholder="ID do nhà cung cấp tunnel cấp"
                value={tunnelId} onChange={event => { setTunnelId(event.currentTarget.value); setFormError("") }}/>
            </div>
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-tunnel-base`}>URL MCP của tunnel (mẫu)</label>
              <input id={`${id}-tunnel-base`} type="url" required
                placeholder="https://mcp.example.com/connect/{tunnel_id}"
                value={endpointUrlTemplate}
                onChange={event => { setEndpointUrlTemplate(event.currentTarget.value); setFormError("") }}/>
              <span className="hh-panel-mcp__hint">Dán địa chỉ MCP từ nhà cung cấp và thay đoạn ID bằng { "{tunnel_id}" }. Client không tự đoán URL hay định dạng ID theo OpenAI.</span>
            </div>
          </div> : <div className="hh-panel-mcp__field">
            <label className="hh-panel-mcp__visually-hidden" htmlFor={`${id}-url`}>URL máy chủ</label>
            <input id={`${id}-url`} type="url" required placeholder="https://example.com/mcp"
              value={serverUrl} onChange={event => setServerUrl(event.currentTarget.value)}/>
          </div>}
        </fieldset>

        <div className="hh-panel-mcp__field">
          <label htmlFor={`${id}-protocol-version`}>Phiên bản giao thức</label>
          <select id={`${id}-protocol-version`} value={protocolVersion}
            onChange={event => setProtocolVersion(event.currentTarget.value as McpProtocolVersion)}>
            <option value="2025-11-25">2025-11-25</option>
            <option value="2026-07-28">2026-07-28</option>
          </select>
        </div>

        <div className="hh-panel-mcp__field hh-panel-mcp__authentication">
          <span className="hh-panel-mcp__field-label">Xác thực</span>
          <div className="hh-panel-mcp__authentication-value">Không xác thực</div>
        </div>
        {formError && <p className="hh-panel-mcp__error" role="alert">{formError}</p>}
      </div>

      <footer className="hh-panel-mcp__footer">
        <button type="button" className="hh-panel-mcp__cancel"
          onClick={() => requestBuffer.push({ type: "dismiss_mcp" })}>Hủy</button>
        <button type="submit" className="hh-panel-mcp__create"
          disabled={!name.trim() || !(kind === "stdio" ? command.trim()
            : kind === "tunnel" ? tunnelId.trim() && endpointUrlTemplate.trim()
              : serverUrl.trim())}>Tạo MCP</button>
      </footer>
    </form>
  </section>
}
