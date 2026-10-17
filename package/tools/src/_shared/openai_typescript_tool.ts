import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TOOL_PROCESS_TIMEOUT_MS,
  processFailure,
  runProcess,
} from "../_runtime/process_runner.js";
import { mergeReadFiles, readFilesFor } from "./read_state.js";
import { failedToolEnvelope, toolError, type HHError } from "./tool_error.shared_leaf.js";
import { decodeToolHostResponse } from "./tool_host_response.js";
import type {
  TypeScriptToolHostRequest, TypeScriptToolHostResponse,
} from "./tool_host_contract.js";
import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "./openai_executable_tool.js";
import { toolResult } from "./openai_executable_tool.js";
import type { ToolExecutionContext } from "./native_tool.js";

export type {
  TypeScriptToolHostRequest, TypeScriptToolHostResponse,
} from "./tool_host_contract.js";

interface RunOpenAITypeScriptToolOptions {
  toolName: string;
  toolCall: OpenAIFunctionToolCall;
  context: ToolExecutionContext;
}

function failureResult(
  toolCall: OpenAIFunctionToolCall,
  toolName: string,
  error: HHError,
): OpenAIToolResultMessage {
  return toolResult(toolCall.id, failedToolEnvelope(toolName, toolCall.id, error));
}

function toolHostPath(): string {
  return fileURLToPath(new URL("../_runtime/tool_host.js", import.meta.url));
}

/**
 * Runs one TypeScript tool in a dedicated Node process.
 *
 * The parent keeps durable/runtime state; the child receives a snapshot and
 * returns the updated read-state snapshot with its result. The child process
 * is the only place where the tool implementation module is imported.
 */
export async function runOpenAITypeScriptTool(
  options: RunOpenAITypeScriptToolOptions,
): Promise<OpenAIToolResultMessage> {
  const { toolCall, toolName, context } = options;
  const request: TypeScriptToolHostRequest = {
    version: 1,
    tool: toolName,
    toolCall,
    context: {
      repositoryPath: context.repositoryPath,
      ...(context.conversationId === undefined
        ? {}
        : { conversationId: context.conversationId }),
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
    },
    readFiles: readFilesFor(context.conversationId, context.requestId),
  };

  let processResult;
  try {
    const runtimeExecutable = realpathSync.native(process.execPath);
    processResult = await runProcess({
      executable: runtimeExecutable,
      args: [toolHostPath()],
      cwd: context.repositoryPath,
      stdin: JSON.stringify(request),
      env: process.env,
      signal: context.signal,
      timeoutMs: DEFAULT_TOOL_PROCESS_TIMEOUT_MS,
    });
  } catch (error) {
    return failureResult(toolCall, toolName, toolError(error, toolName, "start_process"));
  }

  const failure = processFailure(processResult);
  if (failure) {
    return failureResult(toolCall, toolName, {
      source: toolName, operation: "run_process", type: "timeout",
      message: failure.message,
      data: [{ timeout_ms: DEFAULT_TOOL_PROCESS_TIMEOUT_MS }], causes: [],
    });
  }

  const stdout = processResult.stdout.trim();
  if (!stdout) {
    return failureResult(toolCall, toolName, {
      source: "tool_host", operation: "decode_response", type: "protocol_error",
      message: "TypeScript tool host returned no JSON",
      data: [{ exit_code: processResult.code, stderr: processResult.stderr }],
      causes: [],
    });
  }

  let response: TypeScriptToolHostResponse;
  try {
    response = decodeToolHostResponse(stdout, toolCall.id);
  } catch (error) {
    return failureResult(toolCall, toolName, {
      source: "tool_host", operation: "decode_response", type: "protocol_error",
      message: "TypeScript tool host returned invalid JSON",
      data: [{ stdout, stderr: processResult.stderr, exit_code: processResult.code }],
      causes: [toolError(error, "tool_host", "JSON.parse")],
    });
  }

  if (!response.ok) {
    return failureResult(toolCall, toolName, response.error);
  }

  mergeReadFiles(
    response.readFiles,
    context.conversationId,
    context.requestId,
  );
  return response.result;
}
