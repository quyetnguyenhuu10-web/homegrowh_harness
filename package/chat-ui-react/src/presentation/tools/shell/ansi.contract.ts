/** Declaration-only contract extracted from ansi.ts. Runtime APIs remain in their original owner. */

import type { CSSProperties } from "react";

export type AnsiText = {
  text: string;
  style: CSSProperties;
};

export type AnsiLine = AnsiText[];
