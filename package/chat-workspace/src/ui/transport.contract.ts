/** Declaration-only contract extracted from transport.ts. Runtime APIs remain in their original owner. */

export type ImageUploadTransport = {
  uploadImage(conversationId: string, file: File, progress: (loaded: number, total: number) => void): Promise<{
    id: string;
    mime: string;
    size: number;
  }>;
  imageUrl(conversationId: string, id: string): string;
};

/** The private localhost directory endpoint's validated wire entry. Rendering
 * consumers accept it structurally; the transport does not import UI types. */
export type ReadonlyDirectoryEntry = {
  name: string;
  path: string;
  type: "directory" | "file" | "symlink" | "other";
};
