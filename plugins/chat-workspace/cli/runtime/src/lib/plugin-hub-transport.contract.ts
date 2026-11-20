/** The Plugin Hub client consumes a narrow Message Hub port. */
export type PluginHubTransport = {
  readonly endpoint: string
  readonly executable: string
  register(address: string): Promise<string>
  receive(handle: string): Promise<{
    kind: "data" | "receipt"
    message_id: string
    address: string
    status: string
    payload: Uint8Array
  }>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
}
