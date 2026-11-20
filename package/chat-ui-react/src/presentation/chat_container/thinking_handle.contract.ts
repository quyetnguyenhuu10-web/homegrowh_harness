/** Declaration-only contract extracted from thinking_handle.ts. Runtime APIs remain in their original owner. */

export type ThinkingHandle = {
  readonly id: string;
  /** Replace the visible thinking content with the latest snapshot. */
  update(content: string): boolean;
  /** Freeze duration using the completion time, without creating another row. */
  finish(content?: string, finishedAtMs?: number): boolean;
};
