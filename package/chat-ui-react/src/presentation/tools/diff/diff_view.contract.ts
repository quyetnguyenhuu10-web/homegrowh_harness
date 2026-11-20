/** Declaration-only contract extracted from diff_view.shared_leaf.tsx. Runtime APIs remain in their original owner. */

export type DiffRow = {
  type: "added" | "removed";
  oldLine: number | null;
  newLine: number | null;
  text: string;
};
