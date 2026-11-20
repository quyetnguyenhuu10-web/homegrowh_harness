/** Declaration-only contract extracted from tool_handle.ts. Runtime APIs remain in their original owner. */

import type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js";

export type ToolHandle<K extends RenderToolName> = {
  readonly id: string;
  update(patch: Partial<RenderToolPayloadMap[K]>): boolean;
  finish(patch?: Partial<RenderToolPayloadMap[K]>, finishedAtMs?: number): boolean;
};
