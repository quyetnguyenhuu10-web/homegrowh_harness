import type { FontMetadata } from "../fonts/font_metadata.contract.js"

export type FontUploadTransport = {
  listFonts(): Promise<FontMetadata[]>
  uploadFont(file: File): Promise<FontMetadata>
  fontBytes(id: string): Promise<ArrayBuffer>
  removeFont(id: string): Promise<FontMetadata[]>
}
export type FontFaceEnvironment = {
  create(family: string, bytes: ArrayBuffer): FontFace
  add(face: FontFace): void
  remove(face: FontFace): void
}
