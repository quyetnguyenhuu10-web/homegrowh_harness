import { stat } from "node:fs/promises";

import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "../_shared/tool_types.js";
import { readPositiveInteger, requireArguments, requireString, resolveToolPath } from "../_shared/native_tool.shared_leaf.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";
import { markFileRead } from "../_shared/read_state.shared_leaf.js";
import { isBinaryFile } from "../_shared/binary_file.shared_leaf.js";
import {
  DEFAULT_READ_LIMIT,
  MAX_BYTES,
  readDirectoryNames,
  readLines,
  readSample,
} from "../_shared/read_file_data.js";

export const READ_FILE_TOOL_NAME = "read";

type ReadValue = {
  title: string; output: string;
  metadata: { preview: string; truncated: boolean; loaded: string[] };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readOne(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<ReadValue> {
  const args = requireArguments(toolCall, READ_FILE_TOOL_NAME);
  const requested = requireString(args.filePath, "filePath");
  const filePath = resolveToolPath(context, requested);
  const info = await stat(filePath);

  const offset = readPositiveInteger(args.offset, 1);
  const limit =
    args.limit === 0
      ? 0
      : readPositiveInteger(args.limit, DEFAULT_READ_LIMIT);

  if (info.isDirectory()) {
    const names = await readDirectoryNames(filePath);
    const start = offset - 1;
    const sliced = names.slice(start, start + limit);
    const truncated = start + sliced.length < names.length;
    return {
      title: filePath,
      output: [
        `<path>${filePath}</path>`,
        "<type>directory</type>",
        "<entries>",
        sliced.join("\n"),
        truncated
          ? `\n(Showing ${sliced.length} of ${names.length} entries. Use offset=${offset + sliced.length} to continue.)`
          : `\n(${names.length} entries)`,
        "</entries>",
      ].join("\n"),
      metadata: {
        preview: sliced.slice(0, 20).join("\n"),
        truncated,
        loaded: [],
      },
    };
  }

  if (!info.isFile()) {
    throw new Error(`Path is not a regular file: ${filePath}`);
  }

  const sample = await readSample(filePath, info.size);
  if (isBinaryFile(filePath, sample)) {
    throw new Error(`Cannot read binary file: ${filePath}`);
  }

  const file = await readLines(filePath, offset, limit);
  if (file.count < file.offset && !(file.count === 0 && file.offset === 1)) {
    throw new Error(
      `Offset ${file.offset} is out of range for this file (${file.count} lines)`,
    );
  }

  let output = [
    `<path>${filePath}</path>`,
    "<type>file</type>",
    "<content>\n",
  ].join("\n");
  output += file.raw
    .map((line, index) => `${index + file.offset}: ${line}`)
    .join("\n");

  const last = file.offset + file.raw.length - 1;
  const next = last + 1;
  if (file.cut) {
    output += `\n\n(Output capped at ${MAX_BYTES / 1024} KB. Showing lines ${file.offset}-${last}. Use offset=${next} to continue.)`;
  } else if (file.more) {
    output += `\n\n(Showing lines ${file.offset}-${last} of ${file.count}. Use offset=${next} to continue.)`;
  } else {
    output += `\n\n(End of file - total ${file.count} lines)`;
  }
  output += "\n</content>";

  markFileRead(
    filePath,
    context.conversationId,
    context.requestId,
  );

  return {
    title: filePath,
    output,
    metadata: {
      preview: file.raw.slice(0, 20).join("\n"),
      truncated: file.more || file.cut,
      loaded: [],
    },
  };
}

type ReadRequest = { filePath: string; offset?: number; limit?: number };

function validateReadRequests(args: Record<string, unknown>): ReadRequest[] {
  if (Object.keys(args).length !== 1 || !Array.isArray(args.reads)
    || args.reads.length === 0 || args.reads.length > 20) {
    throw new Error("read requires { reads: [{ filePath, offset?, limit? }, ...] } with 1-20 entries.");
  }
  return args.reads.map((item: unknown, index: number) => {
    if (!isRecord(item)) {
      throw new Error(`reads[${index}] must be an object.`);
    }
    const value = item;
    if (Object.keys(value).some(key => !["filePath", "offset", "limit"].includes(key))) {
      throw new Error(`reads[${index}] has unsupported fields.`);
    }
    const filePath = requireString(value.filePath, `reads[${index}].filePath`);
    const offset = readPositiveInteger(value.offset, 1);
    const limit = value.limit === 0 ? 0 : readPositiveInteger(value.limit, DEFAULT_READ_LIMIT);
    return { filePath, offset, limit };
  });
}

/** A single tool call always carries an array, including a one-file read. */
export async function executeReadFileToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const requests = validateReadRequests(requireArguments(toolCall, READ_FILE_TOOL_NAME));
  const results: Array<{
    filePath: string; ok: boolean; output?: string; title?: string;
    metadata?: { preview: string; truncated: boolean; loaded: string[] };
    error?: { message: string };
  }> = [];
  for (const request of requests) {
    try {
      const singleCall: OpenAIFunctionToolCall = {
        ...toolCall,
        function: { ...toolCall.function, arguments: request },
      };
      const value = await readOne(singleCall, context);
      results.push({ filePath: request.filePath, ok: true, ...value });
    } catch (error) {
      results.push({ filePath: request.filePath, ok: false, error: {
        message: error instanceof Error ? error.message : String(error),
      } });
    }
  }
  // Keep structured per-path results in the tool event for UI/history. Session V2
  // projects modelText into verbatim, newline-preserving context using its
  // existing tool-result rules instead of feeding the model JSON-escaped output.
  const modelText = results.map(item => item.ok
    ? item.output ?? ""
    : `<path>${item.filePath}</path>\n<error>${item.error?.message ?? "Read failed"}</error>`
  ).join("\n\n");
  return resultMessage(toolCall, {
    ok: results.every(item => item.ok),
    results,
    modelText,
  });
}
