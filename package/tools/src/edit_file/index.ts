/** Compatibility facade for the native edit_file tool. */
export {
  EDIT_FILE_TOOL_NAME,
  EDIT_FILE_EXECUTABLE,
  editFileToolDefinition,
  executeEditFileToolCall,
} from "./edit_file.public.js";
export type { OpenAIFunctionToolCall, OpenAIFunctionToolDefinition, OpenAIToolResultMessage } from "../_shared/tool_types.js";
