import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";

import { parse } from "smol-toml";

import type { SandboxConfig, SandboxRegistryMode, SessionConfig, WorkspaceConfig } from "./commands.js";
import { failure, makeError, normalizeError, success, type Result } from "./error.js";

type ObjectValue = Record<string, unknown>;
export type StaticSessionConfig = Omit<SessionConfig, "history" | "session_current"> & {
    workspace_registration: WorkspaceConfig;
};
type ConversationAccess = "approval_required" | "full_access" | "read_only";
type ConversationRepoAccess = ConversationAccess | "default";

export type MapStaticConfigInput = {
    workspace_path: string;
    runtime_config_path: string;
};

function objectValue(value: unknown, field: string): ObjectValue {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`${field} must be an object`);
    }
    return value as ObjectValue;
}

function stringValue(value: unknown, field: string, allowEmpty = false): string {
    if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
        throw new Error(`${field} must be ${allowEmpty ? "a string" : "a non-empty string"}`);
    }
    return value;
}

function integerValue(value: unknown, field: string, allowMinusOne = false): number {
    if (!Number.isSafeInteger(value)) throw new Error(`${field} must be an integer`);
    const result = value as number;
    if (allowMinusOne ? result !== -1 && result <= 0 : result < 0) {
        throw new Error(`${field} has an invalid value`);
    }
    return result;
}

function positiveInteger(value: unknown, field: string): number {
    const result = integerValue(value, field);
    if (result <= 0) throw new Error(`${field} must be positive`);
    return result;
}

function configuredPath(configFile: string, value: unknown, field: string): string {
    const configured = stringValue(value, field);
    if (isAbsolute(configured) || /^[A-Za-z]:[\\/]/.test(configured) || configured.startsWith("\\\\")) {
        return configured;
    }
    return resolve(dirname(configFile), configured);
}

function pathKey(path: string): string {
    if (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.includes("\\")) {
        return win32.normalize(path).replace(/[\\/]+$/, "").toLowerCase();
    }
    return resolve(path).replace(/[\\/]+$/, "");
}

function registryMode(value: unknown, field: string): SandboxRegistryMode {
    if (value !== "refresh" && value !== "reconcile") {
        throw new Error(`${field} must be refresh or reconcile`);
    }
    return value;
}

function conversationAccess(value: unknown, field: string, allowDefault: boolean): ConversationRepoAccess {
    if (
        value !== "approval_required"
        && value !== "full_access"
        && value !== "read_only"
        && !(allowDefault && value === "default")
    ) {
        throw new Error(`${field} has an invalid access value`);
    }
    return value as ConversationRepoAccess;
}

function repoEntries(value: unknown, field: string): Array<{ path: string; access: ConversationRepoAccess }> {
    if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
    return value.map((item, index) => {
        const entry = objectValue(item, `${field}[${index}]`);
        return {
            path: stringValue(entry.path, `${field}[${index}].path`),
            access: conversationAccess(entry.access, `${field}[${index}].access`, true),
        };
    });
}

function sandboxConfig(workspacePath: string, access: ConversationAccess): SandboxConfig {
    if (access === "read_only") {
        return { read_only: [workspacePath], read_write: [], network: "none" };
    }
    return {
        read_only: [],
        read_write: [workspacePath],
        network: access === "full_access" ? "internet_client" : "none",
    };
}

function activeConversation(
    source: ObjectValue,
    workspacePath: string,
): { sandbox_config: SandboxConfig; workspace_registration: WorkspaceConfig } {
    const conversations = objectValue(source.conversation, "conversation");
    const activeId = stringValue(conversations.active_id, "conversation.active_id");
    const active = objectValue(conversations[activeId], `conversation.${activeId}`);
    const sandbox = objectValue(active.sandbox, `conversation.${activeId}.sandbox`);
    const workspaceRegistryMode = registryMode(
        sandbox.registry_mode,
        `conversation.${activeId}.sandbox.registry_mode`,
    );
    const defaultAccess = conversationAccess(
        active.access_defauls,
        `conversation.${activeId}.access_defauls`,
        false,
    ) as ConversationAccess;

    const entries = [
        ...repoEntries(active.internal_repo, `conversation.${activeId}.internal_repo`),
        ...repoEntries(active.external_repo, `conversation.${activeId}.external_repo`),
    ];
    const key = pathKey(workspacePath);
    const matches = entries.filter((entry) => pathKey(entry.path) === key);
    if (matches.length > 1) throw new Error(`workspace path is duplicated in active conversation: ${workspacePath}`);

    const selected = matches[0]?.access ?? defaultAccess;
    const effective = selected === "default" ? defaultAccess : selected;
    return {
        sandbox_config: sandboxConfig(workspacePath, effective),
        workspace_registration: {
            path: workspacePath,
            filesystem_access: effective === "read_only" ? "read_only" : "read_write",
            network_access: effective === "full_access" ? "internet_client" : "none",
            registry_mode: workspaceRegistryMode,
        },
    };
}

function activeModel(settings: ObjectValue): {
    credential_signature: string;
    provider: string;
    endpoint: string;
    model_id: string;
    context_limit: number;
    compact_threshold: number;
    compaction_prompt_path: string;
} {
    const activeId = stringValue(settings.active_model, "active_model");
    if (!Array.isArray(settings.model)) throw new Error("model must be an array of tables");
    const matches = settings.model
        .map((value, index) => objectValue(value, `model[${index}]`))
        .filter((model) => model.model_id === activeId);
    if (matches.length === 0) throw new Error(`active_model was not found: ${activeId}`);
    if (matches.length > 1) throw new Error(`active_model is duplicated: ${activeId}`);
    const model = matches[0]!;
    return {
        credential_signature: stringValue(model.credential_id, "model.credential_id"),
        provider: stringValue(model.provider, "model.provider"),
        endpoint: stringValue(model.endpoint, "model.endpoint"),
        model_id: stringValue(model.model_id, "model.model_id"),
        context_limit: positiveInteger(model.context_limit, "model.context_limit"),
        compact_threshold: integerValue(model.compact_threshold, "model.compact_threshold"),
        compaction_prompt_path: stringValue(model.compaction_prompt_path, "model.compaction_prompt_path"),
    };
}

export async function mapStaticConfig(input: MapStaticConfigInput): Promise<Result<StaticSessionConfig>> {
    const operation = "map_static_config";
    if (typeof input.workspace_path !== "string" || input.workspace_path.length === 0 || input.workspace_path.includes("\0")) {
        return failure(makeError(operation, "validation_error", "workspace_path must be a non-empty path"));
    }
    if (
        typeof input.runtime_config_path !== "string"
        || input.runtime_config_path.length === 0
        || input.runtime_config_path.includes("\0")
    ) {
        return failure(makeError(operation, "validation_error", "runtime_config_path must be a non-empty path"));
    }

    const runtimeConfigPath = resolve(input.runtime_config_path);
    try {
        const runtimeSource = parse(await readFile(runtimeConfigPath, "utf8")) as ObjectValue;
        const runtime = objectValue(runtimeSource.runtime, "runtime");
        const configDirectoryEntry = objectValue(runtime.config_directory, "runtime.config_directory");
        const configDirectory = configuredPath(
            runtimeConfigPath,
            configDirectoryEntry.path,
            "runtime.config_directory.path",
        );
        const settingsPath = join(configDirectory, "settings.toml");
        const conversationPath = join(configDirectory, "conversation.toml");

        const [settingsText, conversationText] = await Promise.all([
            readFile(settingsPath, "utf8"),
            readFile(conversationPath, "utf8"),
        ]);
        const settings = parse(settingsText) as ObjectValue;
        const conversation = parse(conversationText) as ObjectValue;
        const model = activeModel(settings);
        const policy = activeConversation(conversation, input.workspace_path);

        const toolDefinitionsPath = configuredPath(
            settingsPath,
            settings.tool_definitions_path,
            "tool_definitions_path",
        );
        const compactionPromptPath = configuredPath(
            settingsPath,
            model.compaction_prompt_path,
            "model.compaction_prompt_path",
        );
        const [toolDefinitionsText, compactionPrompt] = await Promise.all([
            readFile(toolDefinitionsPath, "utf8"),
            readFile(compactionPromptPath, "utf8"),
        ]);
        const toolDefinitions: unknown = JSON.parse(toolDefinitionsText);
        if (!Array.isArray(toolDefinitions)) throw new Error("tool_definitions_path must contain a JSON array");

        return success({
            credential_signature: model.credential_signature,
            tool_definitions: toolDefinitions,
            provider: model.provider,
            endpoint: model.endpoint,
            model_id: model.model_id,
            context_limit: model.context_limit,
            compact_threshold: model.compact_threshold,
            tool_result_timeout_ms: integerValue(runtime.tool_result_timeout_ms, "runtime.tool_result_timeout_ms", true),
            session_timeout_ms: integerValue(runtime.session_timeout_ms, "runtime.session_timeout_ms", true),
            compaction_prompt: compactionPrompt,
            workspace_path: input.workspace_path,
            settings_path: runtimeConfigPath,
            sandbox_config: policy.sandbox_config,
            workspace_registration: policy.workspace_registration,
        });
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [{
            runtime_config_path: runtimeConfigPath,
            workspace_path: input.workspace_path,
        }]));
    }
}
