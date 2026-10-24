import { randomUUID } from "node:crypto"
import { Encoder, Decoder } from "cbor-x"
import { is_hh_error } from "@hh/error-contract"
import { HubChannel } from "../../../../lib/message_hub/ts/hub-channel.js"
import { error, object } from "../protocol.public.js"
import type { ConversationOwner } from "./catalog.js"

const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
const decoder = new Decoder({ useRecords: false, mapsAsObjects: true })
export async function terminalCommand(owner: ConversationOwner, executable: string, runtimePath: string,
  network: string, plan: Record<string, unknown>, route?: { endpoint: string; address: string }): Promise<unknown> {
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\hh-terminal-v2-${owner.id}` : `/tmp/hh-terminal-v2-${owner.id}.sock`
  const hub = await HubChannel.connect(endpoint, executable)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const address = `desktop.terminal.reply.${randomUUID()}`, requestId = randomUUID()
    const handle = await hub.register(address)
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
        const reply: unknown = decoder.decode(packet.payload)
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
