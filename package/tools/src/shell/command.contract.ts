/** Declaration-only contract extracted from command.ts. Runtime APIs remain in their original owner. */

export interface ShellCommand {
  name: "pwsh" | "powershell" | "cmd" | "bash" | "sh";
  executable: string;
  args: string[];
}
