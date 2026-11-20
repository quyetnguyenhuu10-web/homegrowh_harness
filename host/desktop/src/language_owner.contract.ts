/** Declaration-only contract extracted from language_owner.ts. Runtime APIs remain in their original owner. */

export type HostLanguage = "vi" | "en";

/** Renderer-facing, type-only subscription port. No DOM, persistence or owner import. */
export type HostLanguageOwner = {
  current(): HostLanguage
  set(next: HostLanguage): void
  subscribe(listener: (value: HostLanguage) => void): () => void
}
