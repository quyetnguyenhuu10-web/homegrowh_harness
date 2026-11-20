/** Declaration-only contract extracted from page_anchor.ts. Runtime APIs remain in their original owner. */

export type PageAnchorBox = {
  id: string;
  top: number;
  bottom: number;
};

export type PageAnchor = {
  scrollTop: number;
  candidates: readonly {
    id: string;
    offset: number;
  }[];
};
