/** Tool result owns the full snapshot. Persist its payload in the normal tool_result row. */
export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export interface ImageAsset {
  kind: "image_asset";
  asset_id: string;
  sha256: string;
  mime_type: ImageMimeType;
  size_bytes: number;
  data_base64: string;
}

export interface InspectedImage {
  mimeType: ImageMimeType;
  extension: "png" | "jpg" | "webp";
  width: number;
  height: number;
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8192;
export const MAX_IMAGE_PIXELS = 40_000_000;
