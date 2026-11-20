import { ToolFrame } from "../presentation.shared_leaf.js"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import type { GrepResult } from "../../tool_renderer.types.js"
export type { GrepResult } from "../../tool_renderer.types.js";
/** Show grep inputs and available match count, never tool-result errors. */
/** Show grep inputs and available match count, never tool-result errors. */
export function grep(pattern: string, path: string, result: GrepResult | null) {
  const count = result ? translate("tool.search.matches", { count: result.metadata.matches }) : ""
  return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={translate("tool.grep")} icon="search"
    subject={`${pattern}${translate("tool.search.in")}${path || translate("tool.search.workspace")}${count}`}/>
}
