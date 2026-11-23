/** Declaration-only contract extracted from attachment_store.ts. Runtime APIs remain in their original owner. */

export type AttachmentAsset = { id: string; mime: string; size: number }
export type ImageAttachment = AttachmentAsset & { kind?: "image" }

export type AssetUploadPolicy = {
  maxBytes: number;
  sizeError: string;
  classify(prefix: Buffer): {
    mime: string;
    extension: string;
  };
};
