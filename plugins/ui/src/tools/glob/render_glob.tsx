import { ToolFrame } from "../presentation.shared_leaf.js"
import type { GlobResult } from "../../tool_renderer.types.js"
export type { GlobResult } from "../../tool_renderer.types.js"
/** Show glob inputs and available match count, never tool-result errors. */
export function glob(pattern: string, path: string, result: GlobResult | null) {
  const count = result ? ` (${result.metadata.count} matches)` : ""
  return <ToolFrame title="Glob" icon="search" subject={`${pattern} in ${path || "Workspace"}${count}`}/>
}
