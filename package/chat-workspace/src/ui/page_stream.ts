/** Transport-only decoder for one Root history page. The bytes reconstruct
 * the original Result JSON; the UI's existing page/requestId contract is not
 * interpreted or modified here. */
const MAX_FRAME_BYTES = 1024 * 1024

export async function readHistoryPageSse(response: Response): Promise<string> {
  if (!response.body) throw new Error("History page SSE has no body")
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const payloadDecoder = new TextDecoder("utf-8", { fatal: true })
  const parts: Uint8Array[] = []
  let fragment = ""
  let count = 0
  let length = 0
  let completed = false
  const consume = (frame: string) => {
    if (frame.length > MAX_FRAME_BYTES) throw new Error("History page SSE frame exceeds 1 MiB")
    const lines = frame.split("\n")
    if (lines.length !== 3 || lines[1] !== `id: ${count}` || !lines[2]?.startsWith("data: "))
      throw new Error("Invalid history page SSE frame or sequence")
    if (completed) throw new Error("History page SSE contains data after completion")
    const data = lines[2].slice(6)
    if (lines[0] === "event: page-part") {
      if (!data || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))
        throw new Error("Invalid history page SSE base64 payload")
      const binary = atob(data)
      const part = Uint8Array.from(binary, char => char.charCodeAt(0))
      parts.push(part)
      length += part.byteLength
      if (!Number.isSafeInteger(length)) throw new Error("History page SSE byte count overflow")
      count++
    } else if (lines[0] === "event: page-end") {
      if (data !== `${count}:${length}` || count === 0)
        throw new Error("Incomplete history page SSE response")
      completed = true
    } else throw new Error("Unexpected history page SSE event")
  }
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      fragment += decoder.decode(next.value, { stream: true })
      let boundary: number
      while ((boundary = fragment.indexOf("\n\n")) !== -1) {
        const frame = fragment.slice(0, boundary)
        fragment = fragment.slice(boundary + 2)
        consume(frame)
      }
      if (fragment.length > MAX_FRAME_BYTES)
        throw new Error("History page SSE frame exceeds 1 MiB")
    }
    fragment += decoder.decode()
    if (fragment || !completed) throw new Error("History page SSE ended before completion")
    const bytes = new Uint8Array(length)
    let offset = 0
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
    return payloadDecoder.decode(bytes)
  } finally {
    reader.releaseLock()
  }
}
