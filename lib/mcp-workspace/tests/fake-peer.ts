import type { McpDependencies, McpPeerOptions, McpPeer } from "../index.js"

export function fakePeer() {
  const requests: { method: string; input: Record<string, unknown> }[] = []
  let options: McpPeerOptions | undefined, closeCalls = 0
  let nextError: unknown, closeError: unknown
  let onRequest: ((method: string) => Promise<void>) | undefined
  const peer: McpPeer = {
    route: { endpoint: "fixture", address: "fixture.mcp" },
    async request(method, input = {}) {
      requests.push({ method, input })
      await onRequest?.(method)
      if (nextError !== undefined) { const error = nextError; nextError = undefined; throw error }
      return { connected: method === "connect" }
    },
    async close() { closeCalls++; if (closeError !== undefined) throw closeError },
  }
  const dependencies: McpDependencies = { async startPeer(input) { options = input; return peer } }
  return { dependencies, requests, peer,
    get options() { return options }, get closeCalls() { return closeCalls },
    failNext(error: unknown) { nextError = error }, failClose(error: unknown) { closeError = error },
    onRequest(handler: (method: string) => Promise<void>) { onRequest = handler },
    event(event: Record<string, unknown>) { if (!options) throw Error("Peer not started"); options.onEvent(event) },
  }
}
export const originalError = { source: "fixture_native", operation: "connect", type: "system_error",
  message: "original failure", data: [{ api: "CreateProcessW", code: 5 }], causes: [
    { source: "fixture_transport", operation: "receive", type: "system_error", message: "closed", data: [{ code: 109 }], causes: [] },
  ] }
