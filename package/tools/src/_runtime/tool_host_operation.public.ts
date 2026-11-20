import type { OpenAIToolResultMessage } from "../_shared/tool_types.js";
import type {
  TypeScriptToolHostRequest,
  TypeScriptToolHostResponse,
} from "../_shared/tool_host_contract.js";
import { toolError } from "../_shared/tool_error.shared_leaf.js";
import { mergeReadFiles, readFilesFor } from "../_shared/read_state.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";

type ToolExecutor = (
  toolCall: TypeScriptToolHostRequest["toolCall"],
  context: ToolExecutionContext,
) => Promise<OpenAIToolResultMessage>;

const executorLoaders: Record<string, () => Promise<ToolExecutor>> = {
  view_image: async () => (await import("./tool_host_operation.view_image.support_public.js")).executeViewImageToolCall,
  read: async () => (await import("./tool_host_operation.read_file.support_public.js")).executeReadFileToolCall,
  write: async () => (await import("./tool_host_operation.write_file.support_public.js")).executeWriteFileToolCall,
  glob: async () => (await import("./tool_host_operation.glob.support_public.js")).executeGlobToolCall,
  grep: async () => (await import("./tool_host_operation.grep.support_public.js")).executeGrepToolCall,
  web: async () => (await import("./tool_host_operation.web.support_public.js")).executeWebToolCall,
  webfetch: async () => (await import("./tool_host_operation.webfetch.support_public.js")).executeWebfetchToolCall,
  todowrite: async () => (await import("../todowrite/logic.js")).executeTodowriteToolCall,
  Shell: async () => (await import("./tool_host_operation.shell.support_public.js")).executeShellToolCall,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolHostRequest(value: unknown): value is TypeScriptToolHostRequest {
  if (!isRecord(value) || value.version !== 1 || typeof value.tool !== "string"
    || !isRecord(value.context) || typeof value.context.repositoryPath !== "string"
    || (value.context.conversationId !== undefined && typeof value.context.conversationId !== "string")
    || (value.context.requestId !== undefined && typeof value.context.requestId !== "string")
    || !Array.isArray(value.readFiles) || !value.readFiles.every(item => typeof item === "string")
    || !isRecord(value.toolCall) || typeof value.toolCall.id !== "string"
    || value.toolCall.type !== "function" || !isRecord(value.toolCall.function)
    || typeof value.toolCall.function.name !== "string") return false;
  const args = value.toolCall.function.arguments;
  return isRecord(args) || Array.isArray(args) && args.every(isRecord);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function executeRequest(
  request: TypeScriptToolHostRequest,
): Promise<TypeScriptToolHostResponse> {
  if (request.version !== 1) {
    return {
      ok: false,
      error: {
        source: "tool_host", operation: "execute_request", type: "protocol_error",
        message: `Unsupported tool host version: ${String(request.version)}`,
        data: [{ version: request.version }], causes: [],
      },
    };
  }
  const loadExecutor = executorLoaders[request.tool];
  if (!loadExecutor) {
    return {
      ok: false,
      error: {
        source: "tool_host", operation: "load_executor", type: "protocol_error",
        message: `Unsupported TypeScript tool: ${request.tool}`,
        data: [{ tool: request.tool }], causes: [],
      },
    };
  }

  const context: ToolExecutionContext = {
    repositoryPath: request.context.repositoryPath,
    ...(request.context.conversationId === undefined
      ? {}
      : { conversationId: request.context.conversationId }),
    ...(request.context.requestId === undefined
      ? {}
      : { requestId: request.context.requestId }),
  };

  mergeReadFiles(
    request.readFiles,
    context.conversationId,
    context.requestId,
  );

  try {
    const execute = await loadExecutor();
    const result = await execute(request.toolCall, context);
    return {
      ok: true,
      result,
      readFiles: readFilesFor(context.conversationId, context.requestId),
    };
  } catch (error) {
    return {
      ok: false,
      error: toolError(error, request.tool, "execute_tool"),
    };
  }
}

export async function runToolHost(): Promise<void> {
  let response: TypeScriptToolHostResponse;
  try {
    const raw = await readStdin();
    const payload: unknown = JSON.parse(raw);
    if (isRecord(payload) && payload.version !== 1) {
      response = {
        ok: false,
        error: {
          source: "tool_host", operation: "execute_request", type: "protocol_error",
          message: `Unsupported tool host version: ${String(payload.version)}`,
          data: [{ version: payload.version }], causes: [],
        },
      };
    } else {
      if (!isToolHostRequest(payload)) throw new Error("Invalid TypeScript tool host request");
      response = await executeRequest(payload);
    }
  } catch (error) {
    response = {
      ok: false,
      error: toolError(error, "tool_host", "parse_request"),
    };
  }
  process.stdout.write(JSON.stringify(response));
}

// Real Public executable entrypoint, no separate leaf or facade process wrapper.
void runToolHost();
