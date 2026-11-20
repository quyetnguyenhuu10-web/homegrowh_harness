import { stat } from "node:fs/promises";
import { dirname, relative } from "node:path";

import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "../_shared/tool_types.js";
import {
  createGlobMatcher,
} from "../_shared/glob_match.js";
import { readTextFileIfText } from "../_shared/read_text_if_text.js";
import { walkFiles } from "../_shared/walk_files.js";
import type { WalkedFile } from "../_shared/walk_files.contract.js";
import { requireArguments, requireString, resolveToolPath } from "../_shared/native_tool.shared_leaf.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";

export const GREP_TOOL_NAME = "grep";

export async function executeGrepToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const args = requireArguments(toolCall, GREP_TOOL_NAME);
  const pattern = requireString(args.pattern, "pattern");
  const requested = resolveToolPath(context, args.path);
  const info = await stat(requested);

  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch (error) {
    throw new Error(
      `Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const root = info.isDirectory() ? requested : dirname(requested);
  let files: WalkedFile[];
  if (info.isDirectory()) {
    files = await walkFiles(requested);
  } else {
    files = [{
      path: requested,
      relativePath: relative(root, requested).replace(/\\/g, "/"),
      mtimeMs: info.mtimeMs,
    }];
  }

  let include = (_relativePath: string) => true;
  if (args.include !== undefined) {
    if (!Array.isArray(args.include)) {
      throw new Error("include must be an array of glob patterns");
    }
    const patterns = args.include.map((value, index) => {
      if (typeof value !== "string" || !value.trim()) {
        throw new Error(`include[${index}] must be a non-empty string`);
      }
      return createGlobMatcher(value.trim());
    });
    include = (relativePath: string) => patterns.length === 0 || patterns.some((matcher) => matcher(relativePath));
  }
  const rows: Array<{ path: string; line: number; text: string; mtimeMs: number }> = [];

  for (const file of files) {
    if (!include(file.relativePath)) continue;
    const content = await readTextFileIfText(file.path);
    if (content === null) continue;
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      regex.lastIndex = 0;
      if (!regex.test(lines[index])) continue;
      rows.push({
        path: file.path,
        line: index + 1,
        text:
          lines[index].length > 2000
            ? `${lines[index].slice(0, 2000)}...`
            : lines[index],
        mtimeMs: file.mtimeMs,
      });
    }
  }

  rows.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const limit = 100;
  const truncated = rows.length > limit;
  const final = rows.slice(0, limit);
  const output: string[] = [];
  if (final.length === 0) {
    output.push("No files found");
  } else {
    output.push(
      `Found ${rows.length} matches${truncated ? ` (showing first ${limit})` : ""}`,
    );
    let current = "";
    for (const match of final) {
      if (current !== match.path) {
        if (current) output.push("");
        current = match.path;
        output.push(`${match.path}:`);
      }
      output.push(`  Line ${match.line}: ${match.text}`);
    }
  }

  return resultMessage(toolCall, {
    title: pattern,
    metadata: { matches: rows.length, truncated },
    output: output.join("\n"),
  });
}
