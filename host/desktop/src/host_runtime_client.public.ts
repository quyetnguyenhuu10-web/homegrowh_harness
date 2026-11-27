import { error, object } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import type { Result } from "@hh/desktop-protocol/types"
type WorkspaceLaunch = {
  url: string
  entry: {pluginId:string;url:string;remoteUrl?:string}
  extensionUrl:string
  close(): Promise<void>
}

/** Stateless HTTP capability consumer. Every operation is an explicit finite
 * request. There is no attachment, unsolicited delivery, replay, or liveness
 * dependency between the application and this service. */
export function createRemoteHostRuntime(endpoint: string, token: string, extensionEndpoint?:string) {
  const url = new URL(endpoint)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/v1/host/request"
    || url.username || url.password || url.search || url.hash || !/^[0-9a-f]{64}$/.test(token))
    throw error("host_control", "Invalid Host Runtime endpoint or grant")
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
  const managerUrl=(raw:string)=>{
    const candidate=new URL(raw)
    if(candidate.protocol!=="http:"||candidate.hostname!=="127.0.0.1"||!candidate.port||
      candidate.pathname!=="/v1/host/request"||candidate.username||candidate.password||candidate.search||candidate.hash)
      throw error("host_control","Invalid extension manager endpoint")
    return candidate
  }
  let extensionBase=extensionEndpoint?managerUrl(extensionEndpoint):undefined
  const abort = new AbortController()
  let closed = false
  async function request(input: Record<string, unknown>): Promise<Result> {
    if (closed) throw error("host_control", "Host Runtime client is closed")
    const response = await fetch(url, { method: "POST", headers,
      body: JSON.stringify(input), redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]) })
    const packet: unknown = await response.json()
    if (!object(packet) || !("value" in packet) || !("error" in packet) || (!response.ok && packet.error === null))
      throw error("host_control", "Invalid Host Runtime receipt", [{ status: response.status }])
    return packet as Result
  }
  async function value(input: Record<string, unknown>) {
    const receipt = await request(input)
    if (receipt.error !== null) throw receipt.error
    return receipt.value
  }
  async function safe(input: Record<string, unknown>): Promise<Result> {
    try { return await request(input) }
    catch (cause) { return { value: null, error: normalize_error(cause, { source: "desktop", operation: "host_control" }) } }
  }
  async function extensionHttp(path: "/extensions" | "/extensions/open" | "/extensions/close" | "/extensions/request" |
    "/extensions/catalog" | "/extensions/install" | "/extensions/uninstall", input?: Record<string, unknown>): Promise<Result> {
    try {
      if (closed) throw error("host_control", "Host Runtime client is closed")
      if(!extensionBase)throw error("host_control","Extension manager endpoint has not been initialized")
      const response = await fetch(new URL(path, extensionBase), { method: input ? "POST" : "GET", headers,
        ...(input ? {body: JSON.stringify(input)} : {}), redirect: "error",
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) })
      const packet: unknown = await response.json()
      if (!response.ok) {
        if (object(packet) && packet.error) throw packet.error
        throw error("host_control", "Extension HTTP request failed", [{status:response.status}])
      }
      return {value:packet,error:null}
    } catch(cause) { return {value:null,error:normalize_error(cause,{source:"desktop",operation:"extension_http"})} }
  }
  async function close() {
    // Local cancellation only. The caller explicitly requests resource cleanup
    // when appropriate; transport closure is never a business operation.
    if (closed) return
    closed = true
    abort.abort()
  }
  return {
    async start() {
      const entry = await value({ method: "entry" })
      if (!object(entry) || typeof entry.url !== "string" || !object(entry.entry) || typeof entry.extensionUrl!=="string")
        throw error("host_control", "Missing Workspace or extension manager entry")
      extensionBase=managerUrl(entry.extensionUrl)
      return { ...entry, close } as WorkspaceLaunch
    },
    close,
    chatRequest: (input: unknown) => safe({ method: "chat_request", request: input }),
    listExtensions: () => extensionHttp("/extensions"),
    catalogExtensions: () => extensionHttp("/extensions/catalog"),
    installExtension: (id:string) => extensionHttp("/extensions/install",{id}),
    uninstallExtension: (id:string) => extensionHttp("/extensions/uninstall",{id}),
    openExtension: (input: Record<string, unknown>) => extensionHttp("/extensions/open",input),
    closeExtension: (input: {id:string;pageId:string}) => extensionHttp("/extensions/close",input),
    requestExtension: (input: {id:string;endpoint:string;input:unknown}) => extensionHttp("/extensions/request",input),
    vendorConversation: (input: Record<string, unknown>) => safe({...input,method:"vendor_conversation"}),
    refreshModels: (extensionId: string) => safe({method:"refresh_models",extensionId}),
  }
}
