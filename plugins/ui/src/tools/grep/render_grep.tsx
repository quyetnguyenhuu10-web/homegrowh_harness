import { ToolFrame } from "../presentation.shared_leaf.js"
import type { GrepResult } from "../../tool_renderer.types.js"
export type { GrepResult } from "../../tool_renderer.types.js"
/** Show grep inputs and available match count, never tool-result errors. */
export function grep(pattern: string, path: string, result: GrepResult | null) {
  const count = result ? ` (${result.metadata.matches} matches)` : ""
  return <ToolFrame title="Grep" icon="search" subject={`${pattern} in ${path || "Workspace"}${count}`}/>
}
