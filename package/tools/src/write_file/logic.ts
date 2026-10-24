import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
import {
  requireArguments,
  requireString,
  resolveToolPath,
  resultMessage,
  type ToolExecutionContext,
} from "../_shared/native_tool.js";
import { markFileRead, wasFileRead } from "../_shared/read_state.js";
import {
  convertToLineEnding,
  detectLineEnding,
  exists,
  joinBom,
  normalizeLineEndings,
  readFileWithBom,
  splitBom,
} from "../_shared/write_file_data.js";

export const WRITE_FILE_TOOL_NAME = "write";

type WriteValue = {
  title: string; output: string; metadata: { filepath: string; exists: boolean };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type WriteRequest = { filePath: string; content: string };

function validateWriteRequests(args: Record<string, unknown>): WriteRequest[] {
  if (Object.keys(args).length !== 1 || !Array.isArray(args.writes)
    || args.writes.length === 0 || args.writes.length > 20) {
    throw new Error("write requires { writes: [{ filePath, content }, ...] } with 1-20 entries.");
  }
  return args.writes.map((item: unknown, index: number) => {
    if (!isRecord(item)) {
      throw new Error(`writes[${index}] must be an object.`);
    }
    const value = item;
    if (Object.keys(value).some(key => !["filePath", "content"].includes(key))) {
      throw new Error(`writes[${index}] has unsupported fields.`);
    }
    if (typeof value.content !== "string") {
      throw new Error(`writes[${index}].content must be a string.`);
    }
    return {
      filePath: requireString(value.filePath, `writes[${index}].filePath`),
      content: value.content,
    };
  });
}

async function writeOne(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<WriteValue> {
  const args = requireArguments(toolCall, WRITE_FILE_TOOL_NAME);
  const requested = requireString(args.filePath, "filePath");
  if (typeof args.content !== "string") {
    throw new Error("content is required");
  }

  const filePath = resolveToolPath(context, requested);
  const existed = await exists(filePath);
  if (
    existed &&
    !wasFileRead(filePath, context.conversationId, context.requestId)
  ) {
    throw new Error(
      "You must use the read tool before overwriting an existing file.",
    );
  }

  if (existed) {
    const info = await stat(filePath);
    if (info.isDirectory()) {
      throw new Error(`Path is a directory, not a file: ${filePath}`);
    }
  }

  const source = existed
    ? await readFileWithBom(filePath)
    : { bom: false, text: "" };
  const next = splitBom(args.content);
  const nextText = existed
    ? convertToLineEnding(
        normalizeLineEndings(next.text),
        detectLineEnding(source.text),
      )
    : next.text;
  const desiredBom = source.bom || next.bom;

  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, joinBom(nextText, desiredBom), "utf8");
  markFileRead(filePath, context.conversationId, context.requestId);

  return {
    title: filePath,
    metadata: {
      filepath: filePath,
      exists: existed,
    },
    output: "Wrote file successfully.",
  };
}

/** Ordered, non-transactional batch with one outcome for each requested path. */
export async function executeWriteFileToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const requests = validateWriteRequests(requireArguments(toolCall, WRITE_FILE_TOOL_NAME));
  const results: Array<{
    filePath: string; ok: boolean; title?: string; output?: string;
    metadata?: { filepath: string; exists: boolean }; error?: { message: string };
  }> = [];
  for (const request of requests) {
    try {
      const singleCall: OpenAIFunctionToolCall = {
        ...toolCall,
        function: { ...toolCall.function, arguments: request },
      };
      const value = await writeOne(singleCall, context);
      results.push({ filePath: request.filePath, ok: true, ...value });
    } catch (error) {
      results.push({ filePath: request.filePath, ok: false, error: {
        message: error instanceof Error ? error.message : String(error),
      } });
    }
  }
  // The native Session projection uses this exact text, preserving real
  // newlines. The structured results stay intact for the renderer/history.
  const modelText = results.map(item =>
    `<path>${item.filePath}</path>\n${item.ok
      ? "Wrote file successfully."
      : `<error>${item.error?.message ?? "Write failed"}</error>`}`
  ).join("\n\n");
  return resultMessage(toolCall, { ok: results.every(item => item.ok), results, modelText });
}
