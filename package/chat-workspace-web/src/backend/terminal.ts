import { randomUUID } from "node:crypto"
import { Encoder } from "cbor-x"


const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
/** Terminal framing only requires this address, never catalog or DB ownership. */
type TerminalOwner = { id: string; repositoryPath: string; directory: string }
type TerminalWireValidation = {
  error(operation: string, message: string, data?: unknown[]): unknown
  object(value: unknown): value is Record<string, unknown>
  isError(value: unknown): boolean
}
/** The Public Host owns Message Hub selection; Terminal only consumes the
 * addressed mailbox and forwards the unchanged native ACK/CBOR protocol. */
type TerminalHub = {
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
  receive(handle: string): Promise<{ kind: "data" | "receipt"; status: string; payload: Uint8Array }>
  close(): void
}
type TerminalHubConnect = (endpoint: string, executable: string) => Promise<TerminalHub>
export async function terminalCommand(owner: TerminalOwner, executable: string, runtimePath: string,
  network: string, plan: Record<string, unknown>,
  ReplyAssembler: new (requestId: string, validation: TerminalWireValidation) => { accept(payload: Uint8Array): unknown | undefined },
  validation: TerminalWireValidation,
  route: { endpoint: string; address: string } | undefined, connectHub: TerminalHubConnect): Promise<unknown> {
  const { error, object, isError: is_hh_error } = validation
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\hh-terminal-v2-${owner.id}` : `/tmp/hh-terminal-v2-${owner.id}.sock`
  const hub = await connectHub(endpoint, executable)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const address = `desktop.terminal.reply.${randomUUID()}`, requestId = randomUUID()
    const handle = await hub.register(address)
    const assembler = new ReplyAssembler(requestId, validation)
    await hub.send(`terminal.${owner.id}.commands`, encoder.encode({ version: 1, owner_id: owner.id,
      conversation_id: owner.id,
      ...(route ? { terminal_delta_endpoint: route.endpoint, terminal_delta_address: route.address } : {}),
      workspace: owner.repositoryPath, runtime_path: runtimePath, conversation_db_path: owner.directory,
      timeout_ms: 0xffffffff, network, plan, reply_address: address, request_id: requestId }), address)
    return await Promise.race([(async () => {
      for (;;) {
        const packet = await hub.receive(handle)
        if (packet.kind === "receipt") {
          if (packet.status !== "accepted" && packet.status !== "delivered")
            throw error("terminal", "Terminal command delivery failed", [{ status: packet.status }])
          continue
        }
        const reply: unknown = assembler.accept(packet.payload)
        if (reply === undefined) continue
        if (!object(reply) || reply.request_id !== requestId || typeof reply.ok !== "boolean")
          throw error("terminal", "Uncorrelated terminal reply")
        if (!reply.ok) throw is_hh_error(reply.error) ? reply.error : error("terminal", "Invalid terminal error", [reply])
        return reply.value
      }
    })(), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(error("terminal", "Terminal acknowledgement timed out", [{ endpoint }])), 30000)
    })])
  } finally { if (timer) clearTimeout(timer); hub.close() }
}
