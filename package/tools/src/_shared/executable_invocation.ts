import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExecutableCommand } from "./tool_types.js";

/** Resolve one invocation. This leaf has no knowledge of process execution or tool results. */
export function executableInvocation(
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

/** Locate the package image without launching a process or selecting a fallback runtime. */
export function executableWorkingDirectory(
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
