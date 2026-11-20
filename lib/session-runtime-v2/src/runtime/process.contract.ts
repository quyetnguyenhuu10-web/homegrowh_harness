/** Declaration-only contract extracted from process.ts. Runtime APIs remain in their original owner. */

export type RuntimeCloseResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
};
