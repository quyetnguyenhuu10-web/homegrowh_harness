import { createHash, randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir, rename, rm } from "node:fs/promises"
import { once } from "node:events"
import { join } from "node:path"
import type { AttachmentAsset } from "../protocol.public.js"

/** Byte storage is attachment-agnostic. Each kind supplies its own MIME
 * classifier, byte limit and extension. The only enabled kind today is image. */
export type AssetUploadPolicy = {
  maxBytes: number
  sizeError: string
  classify(prefix: Buffer): { mime: string; extension: string }
}

export function assetPath(directory: string, id: string, extension: string): string {
  if (!/^[0-9a-f]{64}$/.test(id) || !/^[a-z0-9]{1,12}$/.test(extension))
    throw Error("Tham chiếu tệp đính kèm không hợp lệ.")
  return join(directory, "assets", id + "." + extension)
}

export async function storeAttachmentBytes(directory: string,
  source: AsyncIterable<Uint8Array>, policy: AssetUploadPolicy): Promise<AttachmentAsset> {
  const assets = join(directory, "assets")
  await mkdir(assets, { recursive: true })
  const temp = join(assets, ".upload-" + randomUUID())
  const output = createWriteStream(temp, { flags: "wx" })
  const hash = createHash("sha256")
  let bytes = 0
  let prefix = Buffer.alloc(0)
  try {
    for await (const part of source) {
      const chunk = Buffer.from(part)
      bytes += chunk.length
      if (bytes > policy.maxBytes) throw Error(policy.sizeError)
      if (prefix.length < 16) prefix = Buffer.concat([prefix, chunk.subarray(0, 16 - prefix.length)])
      hash.update(chunk)
      if (!output.write(chunk)) await once(output, "drain")
    }
    output.end()
    await once(output, "finish")
    if (bytes === 0) throw Error("Tệp đính kèm trống.")
    const { mime, extension } = policy.classify(prefix)
    const metadata = { id: hash.digest("hex"), mime, size: bytes }
    const target = assetPath(directory, metadata.id, extension)
    // Content-addressed uploads may race with uploads of identical bytes.
    try { await rename(temp, target) }
    catch (cause) {
      if (!(cause && typeof cause === "object" && "code" in cause && cause.code === "EEXIST")) throw cause
    }
    return metadata
  } catch (cause) {
    output.destroy()
    throw cause
  } finally {
    await rm(temp, { force: true }).catch(() => undefined)
  }
}
