import { serialize, deserialize } from "node:v8"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"

/** In-process Store fixture exercising serialized copies of each request and
 * response. This enforces a 16 MiB transport budget without Plugin Service.
 */
export async function openRemoteStore() {
  const store = createConversationStore()
  const frames: number[] = []
  const checkFrame = (bytes: Uint8Array) => {
    frames.push(bytes.byteLength)
    if (bytes.byteLength > 16 * 1024 * 1024) throw Error("Store transport exceeded 16 MiB frame cap")
  }
  const database = {
    async invoke(name: string, input: Record<string, unknown> = {}) {
      const request = serialize({ name, input })
      checkFrame(request)
      const received = deserialize(request) as { name: string; input: Record<string, unknown> }
      const output = await store.invoke(received.name, received.input)
      const response = serialize(output)
      checkFrame(response)
      return deserialize(response) as { value: unknown; error: null | {
        source: string; operation: string; type: string; message: string; data: unknown[]; causes: unknown[]
      } }
    },
  }
  return {
    database, frames,
    registry: {
      async resolve(capability: string) {
        return capability === "database.events"
          ? { value: database, error: null }
          : { value: null, error: { source: "database", operation: "resolve", type: "dependency_error",
            message: "Unknown local capability", data: [{ capability }], causes: [] } }
      },
    },
    async close() {},
  }
}
