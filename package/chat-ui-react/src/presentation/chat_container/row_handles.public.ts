/** Public lifecycle owner for correlated compaction, thinking and tool rows.
 * All three adapters operate on the caller's buffer, never SDK-managed history.
 */
export { createCompactionHandle } from "./compaction_handle.js";
export type { CompactionHandle } from "./compaction_handle.contract.js";
export { createThinkingHandle } from "./thinking_handle.js";
export type { ThinkingHandle } from "./thinking_handle.contract.js";
export { createToolHandle } from "./tool_handle.js";
export type { ToolHandle } from "./tool_handle.contract.js";
