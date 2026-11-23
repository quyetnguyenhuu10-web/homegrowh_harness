import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, readFile, stat } from "node:fs/promises"
import type { ImageAttachment } from "./attachment_store.contract.js"

/** The Host owns the storage resource and supplies the one canonical path
 * validator. Image inspection never opens or composes the attachment writer. */
type AssetPath = (directory: string, id: string, extension: string) => string

/** Limits are checked by the owner, not inferred from client-side file metadata.
 * Uploads are raw octets; these bytes NEVER transit the JSON/Message Hub path. */
export const MAX_IMAGE_COUNT = 10
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_SEND_IMAGE_BYTES = 50 * 1024 * 1024
const allowed: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
}
const invalid = (message: string): Error => new Error(message)

export function inspectImageMime(buffer: Buffer): string {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png"
  if (buffer.length >= 3 && buffer.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg"
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF"
    && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp"
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) return "image/gif"
  throw invalid("Ảnh phải có định dạng PNG, JPG, WEBP hoặc GIF hợp lệ.")
}

export function imagePath(directory: string, attachment: ImageAttachment, assetPath: AssetPath): string {
  if (attachment.kind !== undefined && attachment.kind !== "image"
    || !Object.hasOwn(allowed, attachment.mime))
    throw invalid("Tham chiếu ảnh không hợp lệ.")
  return assetPath(directory, attachment.id, allowed[attachment.mime]!)
}

/** Pure image-specific policy, consumed by the Public host's byte writer. */
export const imageUploadPolicy = {
  maxBytes: MAX_IMAGE_BYTES, sizeError: "Ảnh vượt quá giới hạn 20 MiB mỗi ảnh.",
  classify(prefix: Buffer) {
    const mime = inspectImageMime(prefix)
    return { mime, extension: allowed[mime]! }
  },
}

export async function checkSendImages(directory: string, images: readonly ImageAttachment[], assetPath: AssetPath): Promise<void> {
  if (!Array.isArray(images) || images.length > MAX_IMAGE_COUNT)
    throw invalid("Mỗi lần chỉ được gửi tối đa 10 ảnh.")
  let total = 0
  for (const image of images) {
    if (!image || typeof image.id !== "string" || typeof image.mime !== "string"
      || image.kind !== undefined && image.kind !== "image"
      || !Number.isSafeInteger(image.size) || image.size <= 0)
      throw invalid("Thông tin ảnh không hợp lệ.")
    if (image.size > MAX_IMAGE_BYTES) throw invalid("Ảnh vượt quá giới hạn 20 MiB mỗi ảnh.")
    total += image.size
    if (total > MAX_SEND_IMAGE_BYTES) throw invalid("Tổng ảnh vượt quá giới hạn 50 MiB mỗi lần gửi.")
    const file = imagePath(directory, image, assetPath)
    const current = await stat(file)
    const link = await lstat(file)
    if (!current.isFile() || !link.isFile() || current.size !== image.size)
      throw invalid("Ảnh đã thay đổi hoặc không còn tồn tại. Vui lòng tải lại.")
    const hash = createHash("sha256")
    let prefix = Buffer.alloc(0)
    for await (const bytes of createReadStream(file)) {
      const part = Buffer.from(bytes)
      hash.update(part)
      if (prefix.length < 16) prefix = Buffer.concat([prefix, part.subarray(0, 16 - prefix.length)])
    }
    if (hash.digest("hex") !== image.id)
      throw invalid("Ảnh không còn khớp với mã SHA-256 đã tải. Vui lòng tải lại.")
    if (inspectImageMime(prefix) !== image.mime)
      throw invalid("Nội dung ảnh không khớp định dạng đã tải.")
  }
}

export async function readImageAsset(directory: string, image: ImageAttachment, assetPath: AssetPath): Promise<Buffer> {
  await checkSendImages(directory, [image], assetPath)
  return readFile(imagePath(directory, image, assetPath))
}
