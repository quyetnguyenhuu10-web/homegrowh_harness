/** Optional public HTTP request metadata for the local Codex Gateway. */
export function bindCodexEndpoint(url: string, modelId: string, conversationId?: string): string {
  if (!modelId.startsWith("codex/") || !conversationId) return url
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(conversationId))
    throw new Error("Invalid conversation ID")
  const endpoint = new URL(url)
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1"
    || endpoint.port !== "20128" || endpoint.pathname !== "/v1/responses"
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    return url
  endpoint.searchParams.set("hh_conversation_id", conversationId)
  return endpoint.href
}
