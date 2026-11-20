import { stripVTControlCharacters } from "node:util";

import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/tool_types.js";
import { readPositiveInteger, requireArguments, requireString, resolveToolPath } from "../_shared/native_tool.shared_leaf.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";
import { runProcess } from "../_runtime/process_runner.shared_leaf.js";
import { getShellCommand, isShellChoice, ShellResolutionError, SHELL_CHOICES, type ShellChoice } from "../shell/command.js";
import type { ShellCommand } from "../shell/command.contract.js";
import { tailWithMetadata } from "../shell/output.js";
import { requireShellDirectory } from "../shell/workdir.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 30 * 1024;
const MAX_OUTPUT_LINES = 2_000;


export async function executeShellToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
  selectShell: (command: string, requestedShell: ShellChoice) => ShellCommand = getShellCommand,
): Promise<OpenAIToolResultMessage> {
  const args = requireArguments(toolCall, "Shell");
  const command = requireString(args.command, "command");
  const description = requireString(args.description, "description");
  const workdir = resolveToolPath(context, args.workdir);
  const timeout = readPositiveInteger(args.timeout, DEFAULT_TIMEOUT_MS);
  const requestedShell = args.shell ?? "auto";
  if (!isShellChoice(requestedShell)) {
    return resultMessage(toolCall, {
      ok: false,
      error: {
        source: "Shell", operation: "select_shell", type: "validation_error",
        message: "Invalid shell selection",
        data: [{ requested_shell: requestedShell, allowed_shells: SHELL_CHOICES }],
        causes: [],
      },
    });
  }
  await requireShellDirectory(workdir);

  let shell;
  try {
    shell = selectShell(command, requestedShell);
  } catch (error) {
    if (!(error instanceof ShellResolutionError)) throw error;
    return resultMessage(toolCall, {
      ok: false,
      error: {
        source: "Shell", operation: "select_shell",
        type: error.reason === "not_found" ? "dependency_error" : "validation_error",
        message: error.message,
        data: [{ requested_shell: error.requestedShell, platform: error.platform,
          reason: error.reason, candidates: error.candidates }],
        causes: [],
      },
    });
  }
  const result = await runProcess({
    executable: shell.executable,
    args: shell.args,
    cwd: workdir,
    timeoutMs: timeout,
    signal: context.signal,
    maxOutputBytes: MAX_OUTPUT_BYTES * 2,
  });
  const rawOutput = [result.stdout, result.stderr].filter(Boolean).join("\n");
  const formatted = tailWithMetadata(rawOutput, MAX_OUTPUT_LINES, MAX_OUTPUT_BYTES);
  const truncated = formatted.cut || Boolean(result.stdoutTruncated || result.stderrTruncated);
  const output = [
    truncated ? "...output truncated..." : "",
    stripVTControlCharacters(formatted.text) || "(no output)",
    result.timedOut
      ? `shell tool terminated command after exceeding timeout ${timeout} ms.`
      : "",
  ].filter(Boolean).join("\n\n");
  return resultMessage(toolCall, {
    title: description,
    output,
    ansiOutput: rawOutput,
    metadata: {
      output,
      terminalOutput: rawOutput,
      exit: result.code,
      exitCode: result.code,
      timedOut: result.timedOut,
      aborted: result.terminated && !result.timedOut,
      description,
      requestedShell,
      shell: shell.name,
      executable: shell.executable,
      workdir,
      truncated,
    },
  });
}
