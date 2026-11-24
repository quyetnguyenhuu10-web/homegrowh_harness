import { is_hh_error, normalize_error } from "@hh/error-contract"

const fail = (operation, message, data = []) => ({
  source: "chat", operation, type: "protocol_error", message, data, causes: [],
})
const transientSocketFailure = cause => {
  for (let current = cause, depth = 0; current && depth < 5; depth++) {
    if (["ECONNRESET", "ECONNREFUSED", "EPIPE", "UND_ERR_SOCKET"].includes(current.code))
      return true
    current = current.cause
  }
  return false
}

export function createRootEndpointClient(rawEndpoint, token, transport = fetch) {
  let endpoint
  try { endpoint = new URL(rawEndpoint) }
  catch { throw fail("root_endpoint", "Root endpoint URL is invalid") }
  const local = endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname)
  if ((!local && endpoint.protocol !== "https:") || endpoint.username || endpoint.password
    || endpoint.pathname !== "/" || endpoint.search || endpoint.hash
    || token !== undefined && (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token))
    || !local && token === undefined)
    throw fail("root_endpoint", "Root requires a local loopback URL or authenticated HTTPS origin")
  const headers = token === undefined ? {} : { Authorization: "Bearer " + token }
  const call = async (path, options) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await transport(new URL(path, endpoint), { redirect: "error", ...options })
      } catch (cause) {
        // Root can close an idle pooled TCP socket while Chat stays running.
        // Retry ONLY this read-only catalog GET: POST admissions, permission
        // writes and tool results must never be replayed after ambiguous ACK.
        if (path !== "/v1/conversations" || options?.method !== "GET"
          || attempt >= 2 || options?.signal?.aborted || !transientSocketFailure(cause))
          throw normalize_error(cause, { source: "chat", operation: path })
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
        if (options?.signal?.aborted)
          throw normalize_error(options.signal.reason ?? cause,
            { source: "chat", operation: path })
      }
    }
  }
  const readResult = async (response, path) => {
    let packet
    try { packet = await response.json() }
    catch { throw fail(path, "Root response did not contain UTF-8 JSON", [{ status: response.status }]) }
    if (packet === null || typeof packet !== "object" || Array.isArray(packet)
      || Object.keys(packet).sort().join(",") !== "error,value"
      || (packet.error !== null && (!is_hh_error(packet.error) || packet.value !== null))
      || (!response.ok && packet.error === null))
      throw fail(path, "Root returned an invalid Result", [{ status: response.status }])
    if (packet.error !== null) throw packet.error
    return packet.value
  }
  const result = async (path, method, value, signal) => {
    const body = method === "POST" ? JSON.stringify(value) : undefined
    if (body !== undefined && Buffer.byteLength(body) > 16 * 1024 * 1024)
      throw fail(path, "Root request exceeds 16 MiB")
    const response = await call(path, { method, signal, headers: {
      ...headers, Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    }, body })
    return readResult(response, path)
  }
  return {
    listConversations: signal => result("/v1/conversations", "GET", undefined, signal),
    createConversation: (input, signal) => result("/v1/conversations", "POST", input, signal),
    readHistory: (input, signal) => result("/v1/conversation/history", "POST", input, signal),
    readSendStates: (input, signal) => result("/v1/session/states", "POST", input, signal),
    renameConversation: (input, signal) => result("/v1/conversation/title", "POST", input, signal),
    deleteConversation: (input, signal) => result("/v1/conversation/delete", "POST", input, signal),
    send: (input, signal) => result("/v1/session/send", "POST", input, signal),
    control: (input, signal) => result("/v1/session/control", "POST", input, signal),
    enqueueInput: (input, signal) => result("/v1/session/input", "POST", input, signal),
    transcript: (input, signal) => result("/v1/session/transcript", "POST", input, signal),
    feedback: (input, signal) => result("/v1/session/feedback", "POST", input, signal),
    terminalOutput: (input, signal) => result("/v1/conversation/terminal/output", "POST", input, signal),
    terminalHistory: (input, signal) => result("/v1/conversation/terminal/history", "POST", input, signal),
    toolProgress: (input, signal) => result("/v1/tool/progress", "POST", input, signal),
    toolResult: (input, signal) => result("/v1/tool/result", "POST", input, signal),
    async uploadImage(conversationId, body, signal) {
      const path = "/v1/conversation/" + encodeURIComponent(conversationId) + "/image"
      return readResult(await call(path, { method: "POST", body, duplex: "half", signal,
        headers: { ...headers, "Content-Type": "application/octet-stream" } }), path)
    },
    async exportDatabase(conversationId, signal) {
      const path = "/v1/conversation/" + encodeURIComponent(conversationId) + "/database"
      const response = await call(path, { method: "GET", headers, signal })
      if (!response.ok) await readResult(response, path)
      if (!response.body || response.headers.get("Content-Type") !== "application/vnd.sqlite3") {
        await response.body?.cancel()
        throw fail(path, "Root returned an invalid SQLite snapshot")
      }
      return response.body
    },
    async readImage(conversationId, imageId, signal) {
      const path = "/v1/conversation/" + encodeURIComponent(conversationId)
        + "/image/" + encodeURIComponent(imageId)
      const response = await call(path, { method: "GET", headers, signal })
      if (!response.ok) await readResult(response, path)
      const mime = response.headers.get("content-type")
      if (!response.body || !/^image\/(?:png|jpeg|gif|webp)$/.test(mime ?? "")) {
        await response.body?.cancel()
        throw fail(path, "Root returned an invalid image response")
      }
      return { body: response.body, mime }
    },
    async events({ after, signal } = {}) {
      const response = await call("/session-events", { method: "GET", signal, headers: {
        ...headers, Accept: "text/event-stream",
        ...(after === undefined ? {} : { "Last-Event-ID": after }),
      } })
      if (!response.ok) {
        const packet = await response.json().catch(() => null)
        if (is_hh_error(packet?.error)) throw packet.error
      }
      if (!response.ok || !response.body
        || !/^text\/event-stream(?:;|$)/i.test(response.headers.get("Content-Type") ?? "")) {
        // A non-OK response may already have been consumed by response.json().
        // Cancelling its locked stream would mask the protocol error below.
        if (response.body && !response.body.locked) await response.body.cancel()
        throw fail("session_events", "Root did not open the requested event stream", [{ status: response.status }])
      }
      return response.body
    },
  }
}
