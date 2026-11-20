/** The Host-to-TUI publisher needs delivery operations and receipts only.
 * The Host still owns the native Message Hub process and registers all
 * addresses. Its GUI-free publisher depends on this minimal transport port
 * rather than a concrete HubChannel implementation or process lifecycle. */
export type UiHubTransport = {
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
  receive(handle: string): Promise<{
    kind: "data" | "receipt"
    message_id: string
    address: string
    status: string
    payload: Uint8Array
  }>
}
