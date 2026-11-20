/** Declaration-only contract extracted from types.ts. Runtime APIs remain in their original owner. */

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
