import type { ProtocolError as HHError } from "@hh/desktop-protocol/types"
import { createHash, randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir, rename, rm } from "node:fs/promises"
import { pipeline } from "node:stream/promises"
import { join } from "node:path"
import type { AttachmentAsset } from "@hh/desktop-protocol/types"
import type { AssetUploadPolicy } from "./attachment_store.contract.js";


/** Byte storage is attachment-agnostic. Each kind supplies its own MIME
 * classifier, byte limit and extension. The only enabled kind today is image. */
export type { AssetUploadPolicy } from "./attachment_store.contract.js";

export function assetPath(directory: string, id: string, extension: string): string {
  if (!/^[0-9a-f]{64}$/.test(id) || !/^[a-z0-9]{1,12}$/.test(extension))
    throw Error("Tham chiếu tệp đính kèm không hợp lệ.")
  return join(directory, "assets", id + "." + extension)
}

export async function storeAttachmentBytes(directory: string,
  source: AsyncIterable<Uint8Array>, policy: AssetUploadPolicy,
  normalizeError: (cause: unknown, context: { source: string; operation: string; data?: unknown[] }) => HHError): Promise<AttachmentAsset> {
  const assets = join(directory, "assets")
  await mkdir(assets, { recursive: true })
  const temp = join(assets, ".upload-" + randomUUID())
  const hash = createHash("sha256")
  let bytes = 0
  let prefix = Buffer.alloc(0)
  let metadata: AttachmentAsset | undefined
  const failures: HHError[] = []
  try {
    // pipeline owns destruction/close and captures asynchronous stream errors,
    // including open failures before the source has yielded its first chunk.
    await pipeline(source, async function* (input) {
      for await (const part of input) {
        const chunk = Buffer.from(part)
        bytes += chunk.length
        if (bytes > policy.maxBytes) throw Error(policy.sizeError)
        if (prefix.length < 16) prefix = Buffer.concat([prefix, chunk.subarray(0, 16 - prefix.length)])
        hash.update(chunk)
        yield chunk
      }
    }, createWriteStream(temp, { flags: "wx" }))
    if (bytes === 0) throw Error("Tệp đính kèm trống.")
    const { mime, extension } = policy.classify(prefix)
    metadata = { id: hash.digest("hex"), mime, size: bytes }
    const target = assetPath(directory, metadata.id, extension)
    // Content-addressed uploads may race with uploads of identical bytes.
    try { await rename(temp, target) }
    catch (cause) {
      if (!(cause && typeof cause === "object" && "code" in cause && cause.code === "EEXIST")) throw cause
    }
  } catch (cause) {
    failures.push(normalizeError(cause, { source: "chat_workspace", operation: "store_attachment",
      data: [{ path: temp }] }))
  }
  try { await rm(temp, { force: true }) }
  catch (cause) { failures.push(normalizeError(cause, {
    source: "chat_workspace", operation: "cleanup_attachment", data: [{ path: temp }],
  })) }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw {
    source: "chat_workspace", operation: "store_attachment", type: "dependency_error",
    message: "Attachment storage and cleanup failed", data: [{ path: temp }], causes: failures,
  } satisfies HHError
  return metadata!
}
