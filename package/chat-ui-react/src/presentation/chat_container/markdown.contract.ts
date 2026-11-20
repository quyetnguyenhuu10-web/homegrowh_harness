/** Declaration-only contract extracted from markdown.tsx. Runtime APIs remain in their original owner. */

export type StableMarkdownFence = {
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  markup: string;
  content: string;
  html: string;
};

export type MarkdownBlock = {
  id: string;
  kind: "paragraph" | "heading" | "list" | "table" | "blockquote" | "code" | "rule";
  start: number;
  end: number;
  html: string;
  marks: readonly ("bold" | "italic" | "underline" | "strike" | "checkbox" | "inline_code")[];
  /** Only closed, top-level fenced code has an append-stability certificate. */
  certified: boolean;
};

export type MarkdownBlockChange = {
  type: "insert" | "update";
  block: MarkdownBlock;
} | {
  type: "remove";
  id: string;
};
