import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TOOL_PROCESS_TIMEOUT_MS,
  processFailure,
  runProcess,
} from "../_runtime/process_runner.shared_leaf.js";
import type { ToolExecutionContext } from "./native_tool.contract.js";
import type {
  ExecutableCommand, OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "./tool_types.js";
import { toolResult } from "./tool_result.shared_leaf.js";

export type { ExecutableCommand, OpenAIFunctionToolCall, OpenAIFunctionToolDefinition, OpenAIToolResultMessage } from "./tool_types.js";
export { toolResult } from "./tool_result.shared_leaf.js";

/** Only this executable adapter consumes command resolution and native stdout
 * decoding. Keep both independent steps local instead of chaining to two
 * single-consumer private implementation leaves. */
function executableInvocation(
  executableRelativePath: string,
  configuredCommand?: string | ExecutableCommand,
): { path: string; arguments: string[] } {
  const command = configuredCommand ?? executableRelativePath;
  const path = typeof command === "string" ? command : command.path;
  const rawArguments: unknown = typeof command === "string" ? [] : (command.arguments ?? []);
  if (
    typeof path !== "string" ||
    !path.trim() ||
    !Array.isArray(rawArguments) ||
    !rawArguments.every((arg: unknown) => typeof arg === "string")
  ) {
    throw new Error("Executable command requires a nonempty path and string arguments[].");
  }
  // Keep all configured arguments in order; exactly one protocol marker belongs at the end.
  return { path, arguments: [...rawArguments.filter((arg) => arg !== "--toolcall-stdin"), "--toolcall-stdin"] };
}

function executableWorkingDirectory(
  moduleUrl: string,
  toolName: string,
  executableRelativePath: string,
): string {
  const moduleDir = dirname(fileURLToPath(moduleUrl));
  if (existsSync(resolve(moduleDir, executableRelativePath))) {
    return moduleDir;
  }

  for (const start of [process.cwd(), moduleDir]) {
    let current = resolve(start);
    for (let depth = 0; depth < 10; depth += 1) {
      if (existsSync(resolve(current, executableRelativePath))) {
        return current;
      }
      const toolDir = join(current, "tools", toolName);
      if (existsSync(resolve(toolDir, executableRelativePath))) {
        return toolDir;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  throw new Error(`Không tìm thấy executable tương đối ${executableRelativePath} cho ${toolName}.`);
}

function parseExecutableOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) {
    throw new Error("Executable không trả JSON trên stdout.");
  }
  return JSON.parse(text) as unknown;
}

interface RunExecutableToolOptions {
  toolName: string;
  executableRelativePath: string;
  /** Explicit command from runtime configuration; absent means standalone executable. */
  executableCommand?: string | ExecutableCommand;
  moduleUrl: string;
  toolCall: OpenAIFunctionToolCall;
  context: ToolExecutionContext;
}

export function errorPayload(
  tool: string,
  callId: string,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1,
    tool,
    call_id: callId,
    ok: false,
    results: [],
    error: { code, message, ...details },
  };
}

/**
 * Adapter OpenAI-compatible tool_call -> normalized executable envelope ->
 * OpenAI-compatible role=tool result.
 *
 * executableRelativePath được resolve bởi process thông qua cwd của chính module
 * tool, nên caller không phụ thuộc absolute path của checkout.
 */
export async function runOpenAIExecutableTool(
  options: RunExecutableToolOptions,
): Promise<OpenAIToolResultMessage> {
  const { toolCall, toolName, executableRelativePath } = options;

  if (!toolCall || typeof toolCall.id !== "string" || !toolCall.id) {
    throw new Error("OpenAI tool call cần id.");
  }

  if (toolCall.type !== "function") {
    return toolResult(
      toolCall.id,
      errorPayload(
        toolName,
        toolCall.id,
        "invalid_tool_call",
        `Tool call type phải là function, nhận ${String(toolCall.type)}.`,
      ),
    );
  }

  if (toolCall.function?.name !== toolName) {
    return toolResult(
      toolCall.id,
      errorPayload(
        toolName,
        toolCall.id,
        "wrong_tool",
        `Expected ${toolName}, received ${toolCall.function?.name}.`,
      ),
    );
  }

  const rawArguments = toolCall.function.arguments;

  const requests = Array.isArray(rawArguments)
    ? rawArguments
    : [rawArguments];

  if (
    requests.length === 0 ||
    requests.some(
      (item) =>
        typeof item !== "object" ||
        item === null ||
        Array.isArray(item),
    )
  ) {
    return toolResult(
      toolCall.id,
      errorPayload(
        toolName,
        toolCall.id,
        "invalid_arguments",
        "function.arguments phải là object hoặc mảng object không rỗng.",
      ),
    );
  }

  let command: ReturnType<typeof executableInvocation>;
  try {
    command = executableInvocation(executableRelativePath, options.executableCommand);
  } catch (error) {
    return toolResult(
      toolCall.id,
      errorPayload(
        toolName,
        toolCall.id,
        "invalid_executable_configuration",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }

  let moduleDir: string;
  try {
    moduleDir = executableWorkingDirectory(
      options.moduleUrl,
      toolName,
      command.path,
    );
  } catch (error) {
    return toolResult(
      toolCall.id,
      errorPayload(
        toolName,
        toolCall.id,
        "executable_not_found",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }
  const envelope = JSON.stringify({
    version: 1,
    tool: toolName,
    call_id: toolCall.id,
    arguments: { requests },
  });
  const executablePath = resolve(moduleDir, command.path);

  let processResult;
  try {
    processResult = await runProcess({
      executable: executablePath,
      args: command.arguments,
      cwd: options.context.repositoryPath,
      stdin: envelope,
      timeoutMs: DEFAULT_TOOL_PROCESS_TIMEOUT_MS,
      signal: options.context.signal,
    });
  } catch (error) {
    return toolResult(
      toolCall.id,
      errorPayload(
        toolName,
        toolCall.id,
        "executable_start_failed",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }

  const failure = processFailure(processResult);
  if (failure) {
    return toolResult(
      toolCall.id,
      errorPayload(toolName, toolCall.id, failure.code, failure.message),
    );
  }

  try {
    const payload = parseExecutableOutput(processResult.stdout);
    return toolResult(toolCall.id, payload);
  } catch (error) {
    const detail = processResult.stderr.trim();
    return toolResult(
      toolCall.id,
      errorPayload(
        toolName,
        toolCall.id,
        "invalid_executable_output",
        [
          `exit_code=${String(processResult.code)}`,
          error instanceof Error ? error.message : String(error),
          detail ? `stderr=${detail}` : "",
        ]
          .filter(Boolean)
          .join("; "),
      ),
    );
  }
}
