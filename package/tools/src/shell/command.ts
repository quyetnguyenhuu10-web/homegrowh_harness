import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, win32 } from "node:path";

export interface ShellCommand {
  name: "pwsh" | "powershell" | "cmd" | "bash" | "sh";
  executable: string;
  args: string[];
}

export const SHELL_CHOICES = ["auto", "pwsh", "powershell", "cmd", "bash", "sh"] as const;
export type ShellChoice = (typeof SHELL_CHOICES)[number];

export function isShellChoice(value: unknown): value is ShellChoice {
  return typeof value === "string" && SHELL_CHOICES.some((choice) => choice === value);
}

export class ShellResolutionError extends Error {
  constructor(
    readonly requestedShell: ShellChoice,
    readonly platform: NodeJS.Platform,
    readonly reason: "not_found" | "unsupported_platform" | "unsupported_os",
    readonly candidates: string[],
  ) {
    super(reason === "not_found"
      ? `Shell '${requestedShell}' executable not found on ${platform}`
      : `Shell '${requestedShell}' is not supported on ${platform}`);
    this.name = "ShellResolutionError";
  }
}

function executableOnPath(candidate: string, environment: NodeJS.ProcessEnv): string | undefined {
  const pathValue = Object.entries(environment).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const locations = isAbsolute(candidate)
    ? [candidate]
    : pathValue.split(delimiter).filter(Boolean).map((dir) => join(dir, candidate));
  for (const location of locations) {
    try {
      if (!statSync(location).isFile()) continue;
      accessSync(location, constants.X_OK);
      return location;
    } catch {
      // The candidate is unavailable; check the next PATH entry.
    }
  }
  return undefined;
}

/** Select a shell only when its executable exists. Never rerun a failed command in another shell. */
export function getShellCommand(
  command: string,
  requestedShell: ShellChoice = "auto",
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  findExecutable: (candidate: string) => string | undefined = (candidate) => executableOnPath(candidate, environment),
): ShellCommand {
  let choices: Array<{ name: ShellCommand["name"]; candidates: string[] }>;
  if (platform === "win32") {
    const programFiles = environment.ProgramFiles || "C:\\Program Files";
    const systemRoot = environment.SystemRoot || "C:\\Windows";
    choices = [
      { name: "pwsh", candidates: ["pwsh.exe", win32.join(programFiles, "PowerShell", "7", "pwsh.exe")] },
      { name: "powershell", candidates: ["powershell.exe", win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")] },
      { name: "cmd", candidates: ["cmd.exe", environment.ComSpec || "", win32.join(systemRoot, "System32", "cmd.exe")] },
    ];
  } else if (platform === "linux") {
    choices = [
      { name: "bash", candidates: ["/bin/bash", "bash"] },
      { name: "sh", candidates: ["/bin/sh", "sh"] },
    ];
  } else {
    throw new ShellResolutionError(requestedShell, platform, "unsupported_os", []);
  }
  const selected = requestedShell === "auto"
    ? choices
    : choices.filter((choice) => choice.name === requestedShell);
  if (selected.length === 0) {
    throw new ShellResolutionError(requestedShell, platform, "unsupported_platform", []);
  }
  const checked: string[] = [];
  for (const choice of selected) {
    for (const candidate of choice.candidates) {
      if (!candidate) continue;
      checked.push(candidate);
      const executable = findExecutable(candidate);
      if (!executable) continue;
      if (choice.name === "cmd") {
        return { name: choice.name, executable, args: ["/D", "/S", "/C", command] };
      }
      if (choice.name === "pwsh" || choice.name === "powershell") {
        const script = /^\s*["']/.test(command) ? `& ${command}` : command;
        return { name: choice.name, executable, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script] };
      }
      return { name: choice.name, executable, args: choice.name === "bash" ? ["-lc", command] : ["-c", command] };
    }
  }
  throw new ShellResolutionError(requestedShell, platform, "not_found", checked);
}
