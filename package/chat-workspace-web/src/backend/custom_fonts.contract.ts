import type { FontMetadata } from "../fonts/font_metadata.contract.js"
export type CustomFont = FontMetadata

export type CustomFontsPort = {
  list(): CustomFont[] | Promise<CustomFont[]>;
  upload(name: string, source: AsyncIterable<Uint8Array>): Promise<CustomFont>;
  read(id: string): Promise<{ bytes: Buffer; mime: string }>;
  remove(id: string): Promise<CustomFont[]>;
};
