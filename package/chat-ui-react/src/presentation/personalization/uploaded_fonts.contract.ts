import type { PersonalizationFont } from "./custom_fonts.contract.js"

export type FontUploadTransport<Font extends PersonalizationFont = PersonalizationFont> = {
  listFonts(): Promise<Font[]>
  uploadFont(file: File): Promise<Font>
  fontBytes(id: string): Promise<ArrayBuffer>
  removeFont(id: string): Promise<Font[]>
}
export type FontFaceEnvironment = {
  create(family: string, bytes: ArrayBuffer): FontFace
  add(face: FontFace): void
  remove(face: FontFace): void
}
