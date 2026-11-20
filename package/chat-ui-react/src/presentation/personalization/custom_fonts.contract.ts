/** Application-owned, persisted font metadata; font bytes and FontFace lifecycle stay with the caller. */
export type PersonalizationFont = Readonly<{
  id: string
  family: string
  name: string
  format: "ttf" | "otf" | "woff" | "woff2"
  size: number
}>
