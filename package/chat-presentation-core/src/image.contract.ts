/** Declaration-only contract extracted from image.public.ts. Runtime APIs remain in their original owner. */

import type { ImageGenerationRow } from "./types.js";

export type ImageGenerationHandle = {
  readonly id: string;
  update(status: "running" | "generating"): boolean;
  finish(images: ImageGenerationRow["images"]): boolean;
  fail(): boolean;
};
