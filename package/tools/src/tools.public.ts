/** The package-owned Public entry assembles each explicitly requested tool operation. */
import { toolDefinition } from "./tool_definitions.js";
import { runOpenAITypeScriptTool } from "./_shared/openai_typescript_tool.js";
import { errorPayload, runOpenAIExecutableTool, toolResult } from "./_shared/openai_executable_tool.js";
import {
  EDIT_FILE_EXECUTABLE, EDIT_FILE_INVALID_MESSAGE, EDIT_FILE_MODULE_URL, EDIT_FILE_TOOL_NAME,
  editFileCommand, prepareEditFileCall,
} from "./edit_file/prepare.js";
import { TERMINAL_TOOL_NAMES, terminalMissingSession } from "./_shared/terminal_plan.shared_leaf.js";
import { resultMessage } from "./_shared/tool_result.shared_leaf.js";
import globSource from "./glob/definition.json" with { type: "json" };
import grepSource from "./grep/definition.json" with { type: "json" };
import shellSource from "./shell/definition.json" with { type: "json" };
export type { ImageAsset, ImageMimeType } from "./image_asset/types.contract.js";
import type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "./_shared/tool_types.js";
import type { ToolExecutionContext } from "./_shared/native_tool.shared_leaf.js";

export type PublicTool = ((
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
) => Promise<OpenAIToolResultMessage>) & {
  readonly definition: OpenAIFunctionToolDefinition;
};

function publicTool(
  execute: (
    toolCall: OpenAIFunctionToolCall,
    context: ToolExecutionContext,
  ) => Promise<OpenAIToolResultMessage>,
  definition: OpenAIFunctionToolDefinition,
): PublicTool {
  // Each tool must own its metadata. Multiple terminal definitions share the
  // same executor but must not overwrite each other's function.definition.
  return Object.assign((toolCall: OpenAIFunctionToolCall, context: ToolExecutionContext) =>
    execute(toolCall, context), {
    definition: structuredClone(definition),
  });
}

/** Built-in TypeScript tools are data-configured names dispatched by one
 * canonical process adapter. The per-tool Public entrypoints remain their own
 * standalone APIs; this aggregate Public operation composes the lower-level
 * runner directly rather than depending on sibling Public operations. */
function typescriptTool(name: string, definition: OpenAIFunctionToolDefinition): PublicTool {
  return publicTool((toolCall, context) => runOpenAITypeScriptTool({ toolName: name, toolCall, context,
  }), definition);
}

function executeNativeEditFile(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const normalized = prepareEditFileCall(toolCall);
  if (!normalized) return Promise.resolve(toolResult(toolCall.id, errorPayload(
    EDIT_FILE_TOOL_NAME, toolCall.id, "invalid_arguments", EDIT_FILE_INVALID_MESSAGE,
  )));
  return runOpenAIExecutableTool({
    toolName: EDIT_FILE_TOOL_NAME,
    executableRelativePath: EDIT_FILE_EXECUTABLE,
    executableCommand: editFileCommand(context),
    moduleUrl: EDIT_FILE_MODULE_URL,
    toolCall: normalized,
    context,
  });
}

if (globSource.type !== "function") throw new Error("Invalid glob tool definition type");
if (grepSource.type !== "function") throw new Error("Invalid grep tool definition type");
if (shellSource.type !== "function") throw new Error("Invalid Shell tool definition type");

export const read = typescriptTool("read", toolDefinition("read"));
export const view_image = typescriptTool("view_image", toolDefinition("view_image"));
export const write = typescriptTool("write", toolDefinition("write"));
export const edit_file = publicTool(executeNativeEditFile, toolDefinition(EDIT_FILE_TOOL_NAME));
export const glob = typescriptTool("glob", { ...globSource, type: globSource.type });
export const grep = typescriptTool("grep", { ...grepSource, type: grepSource.type });
export const web = typescriptTool("web", toolDefinition("web"));
export const todowrite = typescriptTool("todowrite", toolDefinition("todowrite"));
export const Shell = typescriptTool("Shell", { ...shellSource, type: shellSource.type });
const standaloneTerminal = (toolCall: OpenAIFunctionToolCall): Promise<OpenAIToolResultMessage> =>
  Promise.resolve(resultMessage(toolCall, terminalMissingSession(toolCall.function.name)));
export const TerminalRun = publicTool(standaloneTerminal, toolDefinition(TERMINAL_TOOL_NAMES[0]));
export const TerminalInput = publicTool(standaloneTerminal, toolDefinition(TERMINAL_TOOL_NAMES[1]));
export const TerminalManager = publicTool(standaloneTerminal, toolDefinition(TERMINAL_TOOL_NAMES[2]));

export const TerminalList = publicTool(standaloneTerminal, toolDefinition(TERMINAL_TOOL_NAMES[3]));
export const TerminalKill = publicTool(standaloneTerminal, toolDefinition(TERMINAL_TOOL_NAMES[4]));
