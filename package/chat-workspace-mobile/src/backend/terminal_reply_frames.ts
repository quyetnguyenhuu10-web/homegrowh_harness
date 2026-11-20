import { Decoder } from "cbor-x"

type TerminalReplyValidation = {
  error(operation: string, message: string, data?: unknown[]): unknown
  object(value: unknown): value is Record<string, unknown>
}

const decoder = new Decoder({ useRecords: false, mapsAsObjects: true })
const chunkBytes = 8 * 1024 * 1024
const maximumReplyBytes = 256 * 1024 * 1024

// Terminal-specific Hub reply framing. The Hub transports independent bounded
// CBOR packets; Chat Workspace restores the single logical reply above it.
export class TerminalReplyAssembler {
  private chunks: Buffer[] = []
  private nextIndex = 0
  private totalBytes: number | undefined
  private receivedBytes = 0

  constructor(private readonly requestId: string, private readonly validation: TerminalReplyValidation) {}

  accept(payload: Uint8Array): unknown | undefined {
    const { error, object } = this.validation
    const frame: unknown = decoder.decode(payload)
    if (!object(frame) || !("terminal_reply_chunk" in frame)) {
      if (this.totalBytes !== undefined) throw error("terminal", "Terminal reply multipart interrupted")
      return frame
    }
    if (frame.terminal_reply_chunk !== 1 || frame.request_id !== this.requestId
      || !Number.isSafeInteger(frame.index) || !Number.isSafeInteger(frame.total_bytes)
      || typeof frame.final !== "boolean" || !(frame.bytes instanceof Uint8Array))
      throw error("terminal", "Invalid Terminal multipart reply envelope")
    const index = frame.index as number, total = frame.total_bytes as number, bytes = frame.bytes
    if (index !== this.nextIndex || total <= chunkBytes || total > maximumReplyBytes
      || (this.totalBytes !== undefined && this.totalBytes !== total)
      || bytes.length === 0 || bytes.length > chunkBytes || bytes.length > total - this.receivedBytes)
      throw error("terminal", "Terminal multipart reply sequence or size mismatch")
    this.totalBytes = total
    this.nextIndex++
    this.receivedBytes += bytes.length
    this.chunks.push(Buffer.from(bytes))
    if (frame.final !== (this.receivedBytes === total))
      throw error("terminal", "Terminal multipart reply completion mismatch")
    if (!frame.final) return undefined
    return decoder.decode(Buffer.concat(this.chunks, total))
  }
}
