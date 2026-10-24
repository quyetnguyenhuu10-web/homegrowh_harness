/** Provider-local routing: Session V2 remains a generic Responses client.
 * Bind the Host's trusted conversation identity in the endpoint URL, not
 * in C++ Session V2 request options or the assistant's prompt. */
export function bindCosEndpoint(url: string, modelId: string, conversationId: string): string {
  if (modelId !== "chatgpt-web-cos/native-mcp") return url
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(conversationId))
    throw new Error("COS conversation ID must be a trusted opaque identifier")
  const endpoint = new URL(url)
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" ||
      endpoint.port !== "20132" || endpoint.pathname !== "/v1/responses" ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw new Error("Invalid local ChatGPT Responses endpoint")
  endpoint.searchParams.set("hh_conversation_id", conversationId)
  return endpoint.href
}
