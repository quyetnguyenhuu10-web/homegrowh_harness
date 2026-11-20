/** Public registry operation coordinates tool definitions and registered executors. */
import { toolDefinition } from "../tool_definitions.js";
import { runOpenAITypeScriptTool } from "../_shared/openai_typescript_tool.js";
import { errorPayload, runOpenAIExecutableTool, toolResult } from "../_shared/openai_executable_tool.js";
import {
  EDIT_FILE_EXECUTABLE, EDIT_FILE_INVALID_MESSAGE, EDIT_FILE_MODULE_URL, EDIT_FILE_TOOL_NAME,
  editFileCommand, prepareEditFileCall,
} from "../edit_file/prepare.js";
import globSource from "../glob/definition.json" with { type: "json" };
import grepSource from "../grep/definition.json" with { type: "json" };
import { TERMINAL_TOOL_NAMES, terminalMissingSession } from "../_shared/terminal_plan.shared_leaf.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "../_shared/tool_types.js";
import type { ToolExecutionContext } from "../_shared/native_tool.shared_leaf.js";
import type { HHError } from "../_shared/tool_error.shared_leaf.js";

export interface ToolPlugin {
  definition: OpenAIFunctionToolDefinition;
  execute(
    toolCall: OpenAIFunctionToolCall,
    context: ToolExecutionContext,
  ): Promise<OpenAIToolResultMessage>;
}

/** Registry owns registration and dispatch of built-in tool names. The same
 * canonical TypeScript subprocess adapter executes every plain tool; registry
 * never needs to import another tool's Public API to bind name and schema. */
function typeScriptPlugin(name: string, definition: OpenAIFunctionToolDefinition): ToolPlugin {
  return { definition, execute: (toolCall, context) => runOpenAITypeScriptTool({ toolName: name, toolCall, context,
  }) };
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

function unsupportedToolResult(
  toolCall: OpenAIFunctionToolCall,
): OpenAIToolResultMessage {
  const error: HHError = {
    source: "tools",
    operation: "execute",
    type: "unsupported_tool",
    message: `Tool không được đăng ký: ${toolCall.function.name}`,
    data: [{ tool: toolCall.function.name, tool_call_id: toolCall.id }],
    causes: [],
  };
  return {
    role: "tool",
    tool_call_id: toolCall.id,
    content: JSON.stringify({
      ok: false,
      error,
    }),
  };
}

function registryError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
  return { source: "tools", operation, type, message, data, causes: [] };
}

/**
 * Registry duy nhất cho model-facing tool schema + executor.
 *
 * Context chỉ lấy definitions() để gửi model; runtime chỉ gọi execute().
 * Executor và metadata host-side không bị project vào model context.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolPlugin>();

  register(plugin: ToolPlugin): () => void {
    if (plugin.definition.type !== "function") {
      throw registryError("register", "validation_error", "Tool registry hiện chỉ hỗ trợ function tool.");
    }

    const name = plugin.definition.function.name.trim();
    if (!name) {
      throw registryError("register", "validation_error", "Tool phải có function.name không rỗng.");
    }
    if (this.tools.has(name)) {
      throw registryError("register", "duplicate_registration", `Tool đã được đăng ký: ${name}`, [{ tool: name }]);
    }

    const registered: ToolPlugin = {
      definition: structuredClone(plugin.definition),
      execute: (toolCall, context) => plugin.execute(toolCall, context),
    };
    this.tools.set(name, registered);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.tools.get(name) === registered) {
        this.tools.delete(name);
      }
    };
  }

  definitions(): OpenAIFunctionToolDefinition[] {
    return [...this.tools.values()].map(({ definition }) =>
      structuredClone(definition),
    );
  }

  execute(
    toolCall: OpenAIFunctionToolCall,
    context: ToolExecutionContext,
  ): Promise<OpenAIToolResultMessage> {
    const plugin = this.tools.get(toolCall.function.name);
    if (!plugin) {
      return Promise.resolve(unsupportedToolResult(toolCall));
    }
    return plugin.execute(toolCall, context);
  }
}

export function createDefaultToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register(typeScriptPlugin("view_image", toolDefinition("view_image")));
  registry.register(typeScriptPlugin("read", toolDefinition("read")));
  registry.register(typeScriptPlugin("write", toolDefinition("write")));
  registry.register({
    definition: toolDefinition(EDIT_FILE_TOOL_NAME),
    execute: executeNativeEditFile,
  });
  if (globSource.type !== "function") throw new Error("Invalid glob tool definition type");
  if (grepSource.type !== "function") throw new Error("Invalid grep tool definition type");
  registry.register(typeScriptPlugin("glob", { ...globSource, type: globSource.type }));
  registry.register(typeScriptPlugin("grep", { ...grepSource, type: grepSource.type }));
  registry.register(typeScriptPlugin("web", toolDefinition("web")));
  registry.register(typeScriptPlugin("todowrite", toolDefinition("todowrite")));
  for (const name of TERMINAL_TOOL_NAMES) {
    registry.register({definition: toolDefinition(name), execute: (toolCall) =>
      Promise.resolve(resultMessage(toolCall, terminalMissingSession(toolCall.function.name)))});
  }

  return registry;
}

/** Registry dùng chung bởi context assembly và provider runtime. */
export const toolRegistry = createDefaultToolRegistry();
