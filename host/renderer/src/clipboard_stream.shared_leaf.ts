/** @shared-leaf-reason: Both the main Host renderer and independently sandboxed
 * WebContentsView are authenticated by separate owners but need identical
 * clipboard chunk framing, integrity checks and bounded transfer limits.
 * The one pure policy module is composed with each owner's real IPC sender.
 * @shared-leaf-alternatives: Copying the chunk protocol into both preload/Main
 * paths risks partial clipboard writes and different truncation/security limits;
 * importing either Public Host owner from a sandboxed child is forbidden.
 *
 * The existing single-IPC clipboard path is intentionally bounded to 16MiB.
 * Large, fully persisted Send exports must not be silently truncated, so the
 * privileged Host accepts one authenticated, ordered chunk stream per sender.
 * Memory is bounded and stale transfers expire without retaining any history
 * on disk. Only a complete, verified stream changes OS clipboard.
 * This module is also used by a sandboxed child preload: no Node builtins. */
export const INLINE_CLIPBOARD_CHARS = 16 * 1024 * 1024
export const CLIPBOARD_CHUNK_CHARS = 256 * 1024
export const MAX_CLIPBOARD_CHARS = 256 * 1024 * 1024

export type ClipboardChunkRequest =
  | { action: "begin" }
  | { action: "append"; id: string; index: number; chunk: string }
  | { action: "commit"; id: string; count: number; length: number; checksum: string }
  | { action: "abort"; id: string }

type Transfer = {
  id: string
  chunks: string[]
  length: number
  checksum: number
  timer: ReturnType<typeof setTimeout>
}

// A transport-integrity checksum over the original UTF-16 code units. Auth
// comes from Electron's sender validation and random Host-minted transfer ID;
// this checksum detects accidental corruption without requiring node:crypto
// in a sandboxed preload.
const CHECKSUM_SEED = 0x811c9dc5
function updateChecksum(current: number, text: string): number {
  let value = current
  for (let index = 0; index < text.length; index++)
    value = Math.imul(value ^ text.charCodeAt(index), 0x01000193) >>> 0
  return value
}
const checksumText = (value: number) => value.toString(16).padStart(8, "0")

function requestObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw Error("Invalid clipboard transfer envelope")
  return value as Record<string, unknown>
}

export function createClipboardChunkOwner(writeText: (text: string) => void,
  createId: () => string) {
  const pending = new Map<number, Transfer>()
  const dispose = (senderId: number) => {
    const current = pending.get(senderId)
    if (!current) return
    clearTimeout(current.timer)
    pending.delete(senderId)
  }
  const rearm = (senderId: number, state: Transfer) => {
    clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      if (pending.get(senderId) === state) dispose(senderId)
    }, 60_000)
    state.timer.unref?.()
  }
  const execute = (senderId: number, raw: unknown): string | true => {
    if (!Number.isSafeInteger(senderId) || senderId < 0)
      throw Error("Invalid authenticated clipboard sender")
    const request = requestObject(raw)
    if (request.action === "begin") {
      dispose(senderId)
      const state: Transfer = { id: createId(), chunks: [], length: 0,
        checksum: CHECKSUM_SEED,
        timer: setTimeout(() => {}, 0) }
      state.timer.unref?.()
      pending.set(senderId, state)
      rearm(senderId, state)
      return state.id
    }
    const state = pending.get(senderId)
    if (!state || typeof request.id !== "string" || request.id !== state.id)
      throw Error("No authorized clipboard transfer for this sender")
    if (request.action === "abort") { dispose(senderId); return true }
    if (request.action === "append") {
      if (request.index !== state.chunks.length || typeof request.chunk !== "string"
        || request.chunk.length < 1 || request.chunk.length > CLIPBOARD_CHUNK_CHARS
        || state.length + request.chunk.length > MAX_CLIPBOARD_CHARS) {
        dispose(senderId)
        throw Error("Invalid clipboard chunk or sequence")
      }
      state.chunks.push(request.chunk)
      state.length += request.chunk.length
      state.checksum = updateChecksum(state.checksum, request.chunk)
      rearm(senderId, state)
      return true
    }
    if (request.action === "commit") {
      try {
        if (!Number.isSafeInteger(request.count) || request.count !== state.chunks.length
          || !Number.isSafeInteger(request.length) || request.length !== state.length
          || typeof request.checksum !== "string"
          || request.checksum !== checksumText(state.checksum))
          throw Error("Incomplete or invalid clipboard transfer")
        const value = state.chunks.join("")
        writeText(value)
        return true
      } finally { dispose(senderId) }
    }
    throw Error("Unsupported clipboard transfer operation")
  }
  return { execute, discard: dispose }
}

type ClipboardResult<E> = { value: unknown; error: E | null }

/** Browser preload: preserve intact UTF-16 characters across IPC chunks.
 * Individual chunks stay below both Host IPC bounds; a single OS copy occurs
 * only after the last page and every chunk have been acknowledged. */
export async function copyTextWithChunks<E>(value: string,
  send: (request: ClipboardChunkRequest) => Promise<ClipboardResult<E>>,
): Promise<{ value: true; error: null } | { value: null; error: E }> {
  if (typeof value !== "string" || value.length > MAX_CLIPBOARD_CHARS)
    throw Error("Clipboard text exceeds the maximum supported transfer size")
  const first = await send({ action: "begin" })
  if (first.error !== null) return { value: null, error: first.error }
  if (typeof first.value !== "string" || !/^[0-9a-f-]{36}$/.test(first.value))
    throw Error("Host did not return an authenticated clipboard stream")
  const id = first.value
  let committed = false
  try {
    let index = 0
    let checksum = CHECKSUM_SEED
    for (let start = 0; start < value.length;) {
      let end = Math.min(value.length, start + CLIPBOARD_CHUNK_CHARS)
      // Splitting a UTF-16 surrogate pair between Electron IPC messages can
      // replace it with U+FFFD, so always keep the two code units together.
      if (end < value.length && end > start
        && value.charCodeAt(end - 1) >= 0xD800 && value.charCodeAt(end - 1) <= 0xDBFF
        && value.charCodeAt(end) >= 0xDC00 && value.charCodeAt(end) <= 0xDFFF) end--
      const chunk = value.slice(start, end)
      checksum = updateChecksum(checksum, chunk)
      const part = await send({ action: "append", id, index: index++, chunk })
      if (part.error !== null) return { value: null, error: part.error }
      if (part.value !== true) throw Error("Host did not acknowledge clipboard chunk")
      start = end
    }
    const result = await send({ action: "commit", id, count: index,
      length: value.length, checksum: checksumText(checksum) })
    if (result.error !== null) return { value: null, error: result.error }
    if (result.value !== true) throw Error("Host did not acknowledge clipboard commit")
    committed = true
    return { value: true, error: null }
  } finally {
    if (!committed) await send({ action: "abort", id }).catch(() => undefined)
  }
}
