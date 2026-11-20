/** Declaration-only contract extracted from transcript_geometry.ts. Runtime APIs remain in their original owner. */

export type GeometryRow = {
  id: string;
  height: number;
};

/** Independent row geometry consumed by the mounted layout leaf. The public
 * ChatContainer constructs it before composing the two independent leaves. */
export type TranscriptGeometry = {
  replace(next: readonly GeometryRow[]): void
  spacing(nextOrigin: number, nextGap: number): void
  resize(id: string, height: number): void
  top(id: string): number | undefined
  trimmed(count: number): number
  anchor(scrollTop: number): { id: string; offset: number } | null
}
