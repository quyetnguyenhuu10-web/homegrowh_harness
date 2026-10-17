import {
  editFileToolDefinition,
  executeEditFileToolCall,
} from "../edit_file/index.js";
import {
  executeReadFileToolCall,
  readFileToolDefinition,
} from "../read_file/index.js";
import {
  executeWriteFileToolCall,
  writeFileToolDefinition,
} from "../write_file/index.js";
import {
  executeGlobToolCall,
  globToolDefinition,
} from "../glob/index.js";
import {
  executeGrepToolCall,
  grepToolDefinition,
} from "../grep/index.js";
import {
  executeWebToolCall,
  webToolDefinition,
} from "../web/index.js";
import {
  executeTodowriteToolCall,
  todowriteToolDefinition,
} from "../todowrite/index.js";
import { executeShellToolCall, shellToolDefinition } from "../shell/index.js";
import { executeViewImageToolCall, viewImageToolDefinition } from "../view_image/index.js";
import { executeTerminalToolCall, terminalToolDefinitions } from "../terminal/index.js";
import type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "../_shared/native_tool.js";
import type { HHError } from "../_shared/tool_error.shared_leaf.js";

export interface ToolPlugin {
  definition: OpenAIFunctionToolDefinition;
  execute(
    toolCall: OpenAIFunctionToolCall,
    context: ToolExecutionContext,
  ): Promise<OpenAIToolResultMessage>;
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
      execute: plugin.execute,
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

  registry.register({ definition: viewImageToolDefinition, execute: executeViewImageToolCall });

  registry.register({
    definition: readFileToolDefinition,
    execute: executeReadFileToolCall,
  });
  registry.register({
    definition: writeFileToolDefinition,
    execute: executeWriteFileToolCall,
  });
  registry.register({
    definition: editFileToolDefinition,
    execute: executeEditFileToolCall,
  });
  registry.register({
    definition: globToolDefinition,
    execute: executeGlobToolCall,
  });
  registry.register({
    definition: grepToolDefinition,
    execute: executeGrepToolCall,
  });
  registry.register({
    definition: webToolDefinition,
    execute: executeWebToolCall,
  });
  registry.register({
    definition: todowriteToolDefinition,
    execute: executeTodowriteToolCall,
  });
  registry.register({
    definition: shellToolDefinition,
    execute: executeShellToolCall,
  });
  for (const definition of terminalToolDefinitions) {
    registry.register({definition, execute: executeTerminalToolCall});
  }

  return registry;
}

/** Registry dùng chung bởi context assembly và provider runtime. */
export const toolRegistry = createDefaultToolRegistry();
