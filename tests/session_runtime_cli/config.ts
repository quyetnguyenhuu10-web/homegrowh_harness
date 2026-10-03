import type { HHError } from "@hh/plugin-loader";
import type { SandboxRegistryMode, WorkspaceConfig } from "../../plugins/session-api/src/commands.ts";

export type CliSessionConfig = {
    provider: string;
    model_id: string;
    context_limit: number;
    compact_threshold: number;
    history?: unknown[] | string;
    session_current: unknown | string;
    tool_definitions: unknown[] | string;
    compaction_prompt_path: string;
    workspace_path: string;
    tool_result_timeout_ms?: number;
    session_timeout_ms?: number;
    sandbox_config: { read_only?: string[]; read_write?: string[]; network: "none" | "internet_client" };
};

export type CliConfig = {
    runtime_config_path: string;
    sessions: CliSessionConfig[];
    workspaces: WorkspaceConfig[];
};

function invalid(field: string, value: unknown, message: string): never {
    throw {
        source: "session_runtime_cli", operation: "load_runtime_config", type: "configuration_error",
        message, data: [{ field, value: value ?? null }], causes: [],
    } satisfies HHError;
}

export function workspaceRegistryMode(value: unknown, field = "registry_mode"): SandboxRegistryMode {
    if (value === "refresh" || value === "reconcile") return value;
    return invalid(field, value, "registry_mode must be refresh or reconcile");
}

export function runtimeConfigInput(value: unknown): CliConfig {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return invalid("config", value, "Runtime config must be an object");
    }
    const input = value as Record<string, unknown>;
    if (typeof input.runtime_config_path !== "string" || input.runtime_config_path.length === 0
        || input.runtime_config_path.includes("\0")) {
        return invalid("runtime_config_path", input.runtime_config_path, "runtime_config_path must be a non-empty path");
    }
    if (!Array.isArray(input.sessions) || input.sessions.length === 0) {
        return invalid("sessions", input.sessions, "sessions must be a non-empty array");
    }
    for (const [index, session] of input.sessions.entries()) {
        const field = `sessions[${index}]`;
        if (typeof session !== "object" || session === null || Array.isArray(session)) {
            return invalid(field, session, "Session config must be an object");
        }
        for (const legacyField of ["workspace_registry_mode", "refresh_workspace", "config", "requested_permissions"]) {
            if (Object.hasOwn(session, legacyField)) {
                return invalid(`${field}.${legacyField}`, session[legacyField], "SessionConfig declares requests in sandbox_config; registry mode belongs in workspaces");
            }
        }
        const requested = session.sandbox_config;
        if (typeof requested !== "object" || requested === null || Array.isArray(requested)) {
            return invalid(`${field}.sandbox_config`, requested, "sandbox_config must declare requested permissions");
        }
        for (const permission of ["read_only", "read_write"] as const) {
            const paths = requested[permission];
            if (paths !== undefined && (!Array.isArray(paths) || paths.some((path: unknown) =>
                typeof path !== "string" || path.length === 0 || path.includes("\0")))) {
                return invalid(`${field}.sandbox_config.${permission}`, paths, "Requested filesystem permissions must contain non-empty paths");
            }
        }
        if (requested.network !== "none" && requested.network !== "internet_client") {
            return invalid(`${field}.sandbox_config.network`, requested.network, "Requested network must be none or internet_client");
        }
    }
    if (!Array.isArray(input.workspaces)) return invalid("workspaces", input.workspaces, "workspaces must be an array");
    const workspaces = input.workspaces.map((value: unknown, index: number): WorkspaceConfig => {
        const field = `workspaces[${index}]`;
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
            return invalid(field, value, "Workspace registration must be an object");
        }
        const registration = value as Record<string, unknown>;
        if (typeof registration.path !== "string" || registration.path.length === 0 || registration.path.includes("\0")) {
            return invalid(`${field}.path`, registration.path, "Workspace path must be a non-empty path");
        }
        for (const legacyField of ["access", "filesystem", "network"]) {
            if (Object.hasOwn(registration, legacyField)) return invalid(`${field}.${legacyField}`, registration[legacyField],
                "WorkspaceConfig uses filesystem_access and network_access");
        }
        if (registration.filesystem_access !== "read_only" && registration.filesystem_access !== "read_write") {
            return invalid(`${field}.filesystem_access`, registration.filesystem_access, "Workspace filesystem_access must be read_only or read_write");
        }
        if (registration.network_access !== "none" && registration.network_access !== "internet_client") {
            return invalid(`${field}.network_access`, registration.network_access, "Workspace network_access must be none or internet_client");
        }
        return { path: registration.path, filesystem_access: registration.filesystem_access, network_access: registration.network_access,
            registry_mode: workspaceRegistryMode(registration.registry_mode, `${field}.registry_mode`) };
    });
    return { runtime_config_path: input.runtime_config_path, sessions: input.sessions as CliSessionConfig[], workspaces };
}
