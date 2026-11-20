import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse } from "smol-toml";

/** Host chooses the runtimev2.toml. Native executable and argv come from
 * that file, just like Chat Workspace; never infer an installation layout. */
export function readCredentialCommand(runtimeConfigPath = process.env.HH_RUNTIME_CONFIG_PATH) {
  if (!runtimeConfigPath || !isAbsolute(runtimeConfigPath))
    throw new Error("Codex Gateway requires the Host runtimev2.toml path (HH_RUNTIME_CONFIG_PATH)");
  const runtime = parse(readFileSync(runtimeConfigPath, "utf8")).runtime;
  const command = runtime?.credential_executable;
  if (!command || typeof command !== "object" || Array.isArray(command) ||
      typeof command.path !== "string" || !command.path.trim() ||
      !Array.isArray(command.arguments) ||
      !command.arguments.every(arg => typeof arg === "string"))
    throw new Error("runtimev2.toml has no valid runtime.credential_executable");
  return {
    executable: resolve(dirname(runtimeConfigPath), command.path),
    args: command.arguments,
  };
}
