/** Declaration-only contract extracted from attachment_store.ts. Runtime APIs remain in their original owner. */

export type AssetUploadPolicy = {
  maxBytes: number;
  sizeError: string;
  classify(prefix: Buffer): {
    mime: string;
    extension: string;
  };
};
