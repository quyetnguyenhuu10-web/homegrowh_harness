import { randomUUID } from "node:crypto"
import type { ServerResponse } from "node:http"

const byteLimit = 32 * 1024 * 1024
const frameLimit = 8192

export function createRootEventStream(stringify: (value: unknown) => string) {
  const epoch = randomUUID().replaceAll("-", "")
  const frames: Array<{ wire: string; bytes: number }> = []
  const subscriptions = new Set<() => void>()
  let next = 1
  let first = 1
  let bytes = 0

  return {
    emit(event: unknown) {
      const body = stringify(event)
      const wire = "id: " + epoch + "." + next + "\ndata: " + body + "\n\n"
      const size = Buffer.byteLength(wire)
      if (size > byteLimit) throw {
        source: "root", operation: "publish_event", type: "capacity",
        message: "Original event exceeds the replay capacity", data: [], causes: [],
      }
      next++
      frames.push({ wire, bytes: size })
      bytes += size
      while (frames.length > frameLimit || bytes > byteLimit) {
        bytes -= frames.shift()!.bytes
        first++
      }
      for (const publish of subscriptions) publish()
    },
    subscribe(cursor: string | undefined, response: ServerResponse) {
      const suffix = cursor?.startsWith(epoch + ".") ? cursor.slice(epoch.length + 1) : ""
      let position = cursor === undefined ? next - 1 : cursor === "0" ? 0
        : /^(0|[1-9]\d*)$/.test(suffix) ? Number(suffix) : NaN
      if (!Number.isSafeInteger(position) || position < first - 1 || position >= next)
        throw { source: "root", operation: "subscribe", type: "invalid_cursor",
          message: "Event cursor is outside the retained stream", data: [], causes: [] }

      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      })
      response.flushHeaders()
      let blocked = false
      const publish = () => {
        if (blocked || response.destroyed) return
        if (position < first - 1) { response.destroy(); return }
        while (position < next - 1) {
          const frame = frames[position + 1 - first]
          position++
          if (!response.write(frame.wire)) { blocked = true; return }
        }
      }
      const drain = () => { blocked = false; publish() }
      // Keep the existing HTTP stream open across idle periods in a proxy.
      const pulse = setInterval(() => {
        if (!blocked && !response.destroyed) blocked = !response.write(": heartbeat\n\n")
      }, 15000)
      pulse.unref()
      response.on("drain", drain)
      response.once("close", () => {
        clearInterval(pulse)
        response.removeListener("drain", drain)
        subscriptions.delete(publish)
      })
      subscriptions.add(publish)
      publish()
    },
  }
}
