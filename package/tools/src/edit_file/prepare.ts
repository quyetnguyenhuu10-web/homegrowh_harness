import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";
import type { OpenAIFunctionToolCall } from "../_shared/tool_types.js";

export const EDIT_FILE_TOOL_NAME = "edit_file";
export const EDIT_FILE_INVALID_MESSAGE = "edit_file yêu cầu { edits: [{ path, old_content, new_content }, ...] } với ít nhất một edit hợp lệ.";
export const EDIT_FILE_EXECUTABLE =
  process.platform === "win32"
    ? "executable/homegrowth_harness.exe"
    : "executable/edit_file";

// The executable adapter resolves paths relative to this tool's own directory.
// Retain the original directory when invoked from the package or registry Public API.
export const EDIT_FILE_MODULE_URL = import.meta.url;

export function editFileCommand(context: ToolExecutionContext) {
  return context.nativeTools?.[EDIT_FILE_TOOL_NAME] ?? context.editFileExecutable
    ?? (process.platform === "win32"
      ? { path: EDIT_FILE_EXECUTABLE, arguments: ["--", "edit_file"] }
      : undefined);
}

/** Validate the native edit batch and preserve its ordered request array. */
export function prepareEditFileCall(toolCall: OpenAIFunctionToolCall): OpenAIFunctionToolCall | null {
  const args = toolCall.function.arguments;
  const edits = !Array.isArray(args) && Object.keys(args).length === 1 && Array.isArray(args.edits)
    ? args.edits : null;
  if (!edits?.length || edits.some((edit: unknown) => {
    if (typeof edit !== "object" || edit === null || Array.isArray(edit)) return true;
    return Object.keys(edit).some((key) => !["path", "old_content", "new_content"].includes(key))
      || !("path" in edit) || typeof edit.path !== "string" || !edit.path
      || !("old_content" in edit) || typeof edit.old_content !== "string"
      || !("new_content" in edit) || typeof edit.new_content !== "string";
  })) return null;
  return { ...toolCall, function: { ...toolCall.function, arguments: edits } };
}
