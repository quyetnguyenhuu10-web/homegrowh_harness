// Private MCP form implementation used by the workspace and the public SDK API.
import { useId, useState, type FormEvent } from "react"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- panel styling belongs to this public component
import "./styles.css"
import type { McpConnectionKind, McpProtocolVersion, McpConnection, McpPanelProps } from "./panel_mcp.contract.js";


export type { McpConnectionKind } from "./panel_mcp.contract.js";
export type { McpAuthentication } from "./panel_mcp.contract.js";
export type { McpProtocolVersion } from "./panel_mcp.contract.js";
export type { McpConnection } from "./panel_mcp.contract.js";

export type { McpPanelRequest } from "./panel_mcp.contract.js";

/** The caller owns the request sink, its lifetime and any subsequent MCP operation. */
export type { McpPanelRequestBuffer } from "./panel_mcp.contract.js";

export type { McpPanelProps } from "./panel_mcp.contract.js";

/** Independent, presentation-only MCP creation form. No Hub, persistence or server calls. */
export function McpPanel({ requestBuffer }: McpPanelProps) {
  const { t } = useLocale()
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
          setFormError(t("mcp.form.invalidEnvironment"))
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
        setFormError(t("mcp.form.invalidTunnelId"))
        return
      }
      if (!/^https:\/\/[^\s?#@]+\/[^{]*\{tunnel_id\}[^{}]*$/.test(endpointUrlTemplate.trim())
        || endpointUrlTemplate.trim().split("{tunnel_id}").length !== 2) {
        setFormError(t("mcp.form.invalidTunnelUrl"))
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
      <h2 id={`${id}-title`}>{t("mcp.form.title")}</h2>
      <button type="button" className="hh-panel-mcp__close" aria-label={t("mcp.form.close")}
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
          <label htmlFor={`${id}-name`}>{t("mcp.form.name")}</label>
          <input id={`${id}-name`} autoFocus required maxLength={120}
            placeholder={t("mcp.form.namePlaceholder")} value={name}
            onChange={event => setName(event.currentTarget.value)}/>
        </div>

        <div className="hh-panel-mcp__field">
          <label htmlFor={`${id}-description`}>{t("mcp.form.description")} <span>{t("mcp.form.optional")}</span></label>
          <input id={`${id}-description`} placeholder={t("mcp.form.descriptionPlaceholder")}
            value={description} onChange={event => setDescription(event.currentTarget.value)}/>
        </div>

        <fieldset className="hh-panel-mcp__connection">
          <legend>{t("mcp.form.connection")}</legend>
          <div className="hh-panel-mcp__tabs" role="tablist" aria-label={t("mcp.form.connection")}>
            <button type="button" role="tab" aria-selected={kind === "server_url"}
              className={kind === "server_url" ? "is-active" : ""}
              onClick={() => { setKind("server_url"); setFormError("") }}>{t("mcp.form.serverUrl")}</button>
            <button type="button" role="tab" aria-selected={kind === "tunnel"}
              className={kind === "tunnel" ? "is-active" : ""}
              onClick={() => { setKind("tunnel"); setFormError("") }}>{t("mcp.form.tunnel")}</button>
            <button type="button" role="tab" aria-selected={kind === "stdio"}
              className={kind === "stdio" ? "is-active" : ""}
              onClick={() => { setKind("stdio"); setFormError("") }}>{t("mcp.form.stdio")}</button>
          </div>
          {kind === "stdio" ? <div className="hh-panel-mcp__stdio-fields">
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-command`}>Command <span>{t("mcp.form.required")}</span></label>
              <input id={`${id}-command`} required value={command}
                placeholder="C:\\path\\to\\mcp-server.exe hoặc lệnh trên PATH"
                onChange={event => setCommand(event.currentTarget.value)}/>
            </div>
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-args`}>Arguments <span>{t("mcp.form.argumentHint")}</span></label>
              <textarea id={`${id}-args`} rows={2} value={argumentsText}
                placeholder={"--config\nC:\\path with spaces\\config.json"}
                onChange={event => setArgumentsText(event.currentTarget.value)}/>
            </div>
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-env`}>Environment <span>{t("mcp.form.envHint")}</span></label>
              <textarea id={`${id}-env`} rows={2} value={environmentText}
                placeholder="EXAMPLE_KEY=value"
                onChange={event => { setEnvironmentText(event.currentTarget.value); setFormError("") }}/>
              <span className="hh-panel-mcp__hint">{t("mcp.form.envSaveHint")}</span>
            </div>
          </div> : kind === "tunnel" ? <div className="hh-panel-mcp__stdio-fields">
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-tunnel-id`}>Tunnel ID</label>
              <input id={`${id}-tunnel-id`} required spellCheck={false}
                placeholder={t("mcp.form.tunnelId")}
                value={tunnelId} onChange={event => { setTunnelId(event.currentTarget.value); setFormError("") }}/>
            </div>
            <div className="hh-panel-mcp__field">
              <label htmlFor={`${id}-tunnel-base`}>{t("mcp.form.tunnelTemplate")}</label>
              <input id={`${id}-tunnel-base`} type="url" required
                placeholder="https://mcp.example.com/connect/{tunnel_id}"
                value={endpointUrlTemplate}
                onChange={event => { setEndpointUrlTemplate(event.currentTarget.value); setFormError("") }}/>
              <span className="hh-panel-mcp__hint">{t("mcp.form.tunnelHelp")}</span>
            </div>
          </div> : <div className="hh-panel-mcp__field">
            <label className="hh-panel-mcp__visually-hidden" htmlFor={`${id}-url`}>{t("mcp.form.serverUrl")}</label>
            <input id={`${id}-url`} type="url" required placeholder="https://example.com/mcp"
              value={serverUrl} onChange={event => setServerUrl(event.currentTarget.value)}/>
          </div>}
        </fieldset>

        <div className="hh-panel-mcp__field">
          <label htmlFor={`${id}-protocol-version`}>{t("mcp.form.version")}</label>
          <select id={`${id}-protocol-version`} value={protocolVersion}
            onChange={event => setProtocolVersion(event.currentTarget.value as McpProtocolVersion)}>
            <option value="2025-11-25">2025-11-25</option>
            <option value="2026-07-28">2026-07-28</option>
          </select>
        </div>

        <div className="hh-panel-mcp__field hh-panel-mcp__authentication">
          <span className="hh-panel-mcp__field-label">{t("mcp.form.auth")}</span>
          <div className="hh-panel-mcp__authentication-value">{t("mcp.form.noAuth")}</div>
        </div>
        {formError && <p className="hh-panel-mcp__error" role="alert">{formError}</p>}
      </div>

      <footer className="hh-panel-mcp__footer">
        <button type="button" className="hh-panel-mcp__cancel"
          onClick={() => requestBuffer.push({ type: "dismiss_mcp" })}>{t("mcp.form.cancel")}</button>
        <button type="submit" className="hh-panel-mcp__create"
          disabled={!name.trim() || !(kind === "stdio" ? command.trim()
            : kind === "tunnel" ? tunnelId.trim() && endpointUrlTemplate.trim()
              : serverUrl.trim())}>{t("mcp.form.create")}</button>
      </footer>
    </form>
  </section>
}
