/** Only the Host-provided mount fields consumed by the Open File boot adapter.
 * Tab ownership, DOM lifecycle and language notification remain Host-owned;
 * this declares no Desktop runtime implementation dependency. */
export type OpenFileMountContext = {
  runtimeId: string
  assetBase: string
}

/** The browser Public composition root supplies the canonical locale owner.
 * The lightweight mount adapter must not import another package's runtime. */
export type OpenFilePanelLanguage = {
  language: { setLocale(value: "vi" | "en"): void }
  translate(key: string): string
  attach(root: Element): () => void
}
