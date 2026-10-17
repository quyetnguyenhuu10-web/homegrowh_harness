import { stat } from "node:fs/promises";
import type { HHError } from "../_shared/tool_error.shared_leaf.js";

/** Shell-only filesystem leaf. It validates one explicit cwd, without changing it. */
export async function requireShellDirectory(path: string): Promise<void> {
  const info = await stat(path);
  if (info.isDirectory()) return;

  const error: HHError = {
    source: "Shell",
    operation: "validate_workdir",
    type: "validation_error",
    message: `workdir must be an existing directory: ${path}`,
    data: [{ path }],
    causes: [],
  };
  throw error;
}
