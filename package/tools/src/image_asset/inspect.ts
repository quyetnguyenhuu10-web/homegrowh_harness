import type { InspectedImage } from "./types.contract.js";
import { MAX_IMAGE_BYTES, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from "./limits.shared_leaf.js";

function invalid(message: string, data: unknown[] = []): never {
  throw { source: "view_image", operation: "inspect_image", type: "validation_error",
    message, data, causes: [] };
}

function dimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) {
    invalid("Image dimensions exceed allowed bounds", [{ width, height,
      max_dimension: MAX_IMAGE_DIMENSION, max_pixels: MAX_IMAGE_PIXELS }]);
  }
}

function png(bytes: Buffer): InspectedImage | null {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return null;
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") {
    invalid("Invalid PNG header");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  dimensions(width, height);
  // Walk chunk boundaries and require a complete IEND, without decoding pixels.
  let cursor = 8;
  let ended = false;
  while (cursor + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(cursor);
    const next = cursor + 12 + length;
    if (!Number.isSafeInteger(next) || next > bytes.length) invalid("Truncated PNG chunk");
    if (bytes.toString("ascii", cursor + 4, cursor + 8) === "IEND") {
      if (length !== 0 || next !== bytes.length) invalid("Malformed PNG IEND chunk");
      ended = true;
      break;
    }
    cursor = next;
  }
  if (!ended) invalid("PNG missing terminal IEND chunk");
  return { mimeType: "image/png", extension: "png", width, height };
}

function jpeg(bytes: Buffer): InspectedImage | null {
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  if (bytes.length < 6 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    invalid("Truncated JPEG image");
  }
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) invalid("Invalid JPEG segment marker");
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) invalid("Truncated JPEG segment");
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) invalid("Invalid JPEG segment length");
    if ((marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) invalid("Invalid JPEG frame header");
      const width = bytes.readUInt16BE(offset + 5);
      const height = bytes.readUInt16BE(offset + 3);
      dimensions(width, height);
      return { mimeType: "image/jpeg", extension: "jpg", width, height };
    }
    offset += length;
  }
  return invalid("JPEG missing frame dimensions");
}

function webp(bytes: Buffer): InspectedImage | null {
  if (bytes.length < 12 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") return null;
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) invalid("Invalid WebP RIFF size");
  if (bytes.length < 30) invalid("Truncated WebP image");
  const kind = bytes.toString("ascii", 12, 16);
  const size = bytes.readUInt32LE(16);
  if (20 + size > bytes.length) invalid("Invalid WebP chunk size");
  let width: number;
  let height: number;
  if (kind === "VP8X") {
    if (size < 10) invalid("Truncated WebP VP8X header");
    width = 1 + bytes.readUIntLE(24, 3);
    height = 1 + bytes.readUIntLE(27, 3);
  } else if (kind === "VP8L") {
    if (size < 5 || bytes[20] !== 0x2f) invalid("Invalid WebP VP8L header");
    const dimensionsField = bytes.readUInt32LE(21);
    width = (dimensionsField & 0x3fff) + 1;
    height = ((dimensionsField >>> 14) & 0x3fff) + 1;
  } else if (kind === "VP8 ") {
    if (size < 10 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      invalid("Invalid WebP VP8 frame header");
    }
    width = bytes.readUInt16LE(26) & 0x3fff;
    height = bytes.readUInt16LE(28) & 0x3fff;
  } else {
    invalid("Unsupported WebP encoding");
  }
  dimensions(width, height);
  return { mimeType: "image/webp", extension: "webp", width, height };
}

/** A standalone validation leaf: type is derived from bytes, never filename or MIME metadata. */
export function inspectImage(bytes: Uint8Array, declaredMimeType?: string): InspectedImage {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    invalid("Image must contain 1..10 MiB of binary data", [{ size_bytes: bytes?.byteLength }]);
  }
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const inspection = png(data) ?? jpeg(data) ?? webp(data);
  if (!inspection) invalid("Unsupported image signature; expected PNG, JPEG, or WebP");
  if (declaredMimeType !== undefined) {
    const normalized = (declaredMimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
    const acceptable = normalized === inspection.mimeType ||
      (normalized === "image/jpg" && inspection.mimeType === "image/jpeg") ||
      normalized === "application/octet-stream";
    if (!acceptable) invalid("Image MIME type differs from its signature", [{ declared: declaredMimeType,
      detected: inspection.mimeType }]);
  }
  return inspection;
}
