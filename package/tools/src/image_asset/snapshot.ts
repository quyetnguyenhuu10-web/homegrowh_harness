import { createHash } from "node:crypto";
import type { ImageAsset, InspectedImage } from "./types.contract.js";

/** In-memory image snapshot; the normal tool_result row owns persistence. */
export function snapshotImage(bytes: Uint8Array, inspected: InspectedImage): ImageAsset {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    kind: "image_asset",
    asset_id: `sha256:${sha256}`,
    sha256,
    mime_type: inspected.mimeType,
    size_bytes: bytes.byteLength,
    data_base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
  };
}
