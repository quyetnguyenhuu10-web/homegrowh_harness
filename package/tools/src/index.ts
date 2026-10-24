import {
  executeEditFileToolCall,
  editFileToolDefinition,
} from "./edit_file/index.js";
import {
  executeGlobToolCall,
  globToolDefinition,
} from "./glob/index.js";
import {
  executeGrepToolCall,
  grepToolDefinition,
} from "./grep/index.js";
import {
  executeReadFileToolCall,
  readFileToolDefinition,
} from "./read_file/index.js";
import {
  executeTodowriteToolCall,
  todowriteToolDefinition,
} from "./todowrite/index.js";
import { executeShellToolCall, shellToolDefinition } from "./shell/index.js";
import { executeTerminalToolCall, terminalToolDefinitions } from "./terminal/index.js";
import { executeViewImageToolCall, viewImageToolDefinition } from "./view_image/index.js";
export type { ImageAsset, ImageMimeType } from "./image_asset/types.js";
import {
  executeWebToolCall,
  webToolDefinition,
} from "./web/index.js";
import {
  executeWriteFileToolCall,
  writeFileToolDefinition,
} from "./write_file/index.js";
import type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "./_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "./_shared/native_tool.js";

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

export const read = publicTool(executeReadFileToolCall, readFileToolDefinition);
export const view_image = publicTool(executeViewImageToolCall, viewImageToolDefinition);
export const write = publicTool(executeWriteFileToolCall, writeFileToolDefinition);
export const edit_file = publicTool(executeEditFileToolCall, editFileToolDefinition);
export const glob = publicTool(executeGlobToolCall, globToolDefinition);
export const grep = publicTool(executeGrepToolCall, grepToolDefinition);
export const web = publicTool(executeWebToolCall, webToolDefinition);
export const todowrite = publicTool(executeTodowriteToolCall, todowriteToolDefinition);
export const Shell = publicTool(executeShellToolCall, shellToolDefinition);
export const TerminalRun = publicTool(executeTerminalToolCall, terminalToolDefinitions[0]);
export const TerminalInput = publicTool(executeTerminalToolCall, terminalToolDefinitions[1]);
export const TerminalManager = publicTool(executeTerminalToolCall, terminalToolDefinitions[2]);

export const TerminalList = publicTool(executeTerminalToolCall, terminalToolDefinitions[3]);
export const TerminalKill = publicTool(executeTerminalToolCall, terminalToolDefinitions[4]);
