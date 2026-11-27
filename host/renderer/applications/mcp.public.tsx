import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { McpWorkspace, type McpWorkspaceRequest } from "@hh/chat-ui-react/mcp"
import { setLocale } from "@hh/chat-ui-react/locale"
import { object, error } from "@hh/desktop-protocol"
import type { McpServer } from "@hh/desktop-protocol/types"
import { ApplicationFrame, useApplicationErrors } from "./application_frame.js"
import { preferences, request } from "./application_port.js"
function App() {
  const { banner, report } = useApplicationErrors()
  const [servers, setServers] = useState<McpServer[]>()
  const [mountRevision, setMountRevision] = useState(0)
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map())
  const pendingRef = useRef(new Map<string, boolean>())
  const revision = useRef(-1)
  const accept = (value: unknown) => {
    if (!object(value) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || !Array.isArray(value.servers)
      || !value.servers.every(server => object(server) && typeof server.id === "string" && typeof server.name === "string" && typeof server.connected === "boolean"))
      throw error("mcp_catalog", "Invalid MCP catalog receipt")
    if (Number(value.revision) < revision.current) return
    revision.current = Number(value.revision)
    setServers(value.servers as McpServer[])
    for (const server of value.servers) if (pendingRef.current.get(server.id) === server.connected) pendingRef.current.delete(server.id)
    setPending(new Map(pendingRef.current))
  }
  useEffect(() => {
    let live = true, localeRevision = 0
    const refresh = () => {
      const version = localeRevision
      void request({ method: "mcp_list" }).then(value => { if (live) accept(value) }).catch(report)
      void preferences().then(value => { if (live && localeRevision === version) setLocale(value.locale) }).catch(report)
    }
    const stop = window.hhApplication.subscribe(event => {
      if (event.type === "mcp_catalog") { try { accept(event) } catch (cause) { report(cause) } }
      else if (event.type === "ui_preferences_changed" && event.preferences) { localeRevision++; setLocale(event.preferences.locale) }
      else if (event.type === "activate" || event.type === "resync") refresh()
      else if (event.type === "deactivate") setMountRevision(value => value + 1)
    })
    refresh()
    return () => { live = false; stop() }
  }, [])
  const execute = (input: McpWorkspaceRequest) => {
    if (input.type === "dismiss_mcp") return
    if (input.type === "set_mcp_connection") {
      if (pendingRef.current.has(input.mcpId)) return
      pendingRef.current.set(input.mcpId, input.connected); setPending(new Map(pendingRef.current))
      void request({ method: "mcp_connect", mcpId: input.mcpId, connected: input.connected }).then(accept).catch(cause => {
        pendingRef.current.delete(input.mcpId); setPending(new Map(pendingRef.current)); report(cause)
      })
    } else void request({ method: "mcp_create", server: { name: input.name, description: input.description,
      connection: input.connection, authentication: input.authentication, protocolVersion: input.protocolVersion } }).then(accept).catch(report)
  }
  return <ApplicationFrame banner={banner}><McpWorkspace key={mountRevision} servers={servers} pendingConnections={pending} requestBuffer={{ push: execute }}/></ApplicationFrame>
}
createRoot(document.getElementById("root")!).render(<App/>)
