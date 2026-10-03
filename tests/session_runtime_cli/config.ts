import type { HHError } from "@hh/plugin-loader";
import type { SandboxRegistryMode } from "../../plugins/session-api/src/commands.ts";

export function workspaceRegistryMode(value: unknown = "reconcile"): SandboxRegistryMode {
    if (value === "refresh" || value === "reconcile") return value;
    throw {
        source: "session_runtime_cli",
        operation: "load_runtime_config",
        type: "configuration_error",
        message: "workspace_registry_mode must be refresh or reconcile",
        data: [{ field: "workspace_registry_mode", value }],
        causes: [],
    } satisfies HHError;
}
