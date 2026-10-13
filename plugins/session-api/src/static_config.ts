import { readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";

import { parse } from "smol-toml";

import type {
    FilesystemAccess,
    NetworkAccess,
    SandboxRegistryMode,
    SessionConfig,
    SessionConfigV2,
} from "./commands.js";
import { failure, makeError, normalizeError, success, type Result } from "./error.js";
import { projectThinkingCurrent, projectThinkingHistory } from "./history_policy.js";

type ObjectValue = Record<string, unknown>;
export type StaticSessionConfig =
    Omit<SessionConfigV2, "conversation"> & {
        conversation: Omit<SessionConfigV2["conversation"], "history" | "current">;
    };
type ConversationAccess = "approval_required" | "full_access" | "read_only";
type ConversationRepoAccess = ConversationAccess | "default";

export type MapStaticConfigInput = {
    workspace_path: string;
    runtime_config_path: string;
    model_id: string;
};

export type BuildSessionConfigInput = MapStaticConfigInput & {
    history: unknown[];
    session_current: unknown;
};

export type ModelSummary = {
    provider: string;
    model_id: string;
    name: string;
    credential_signature: string;
    context_limit: number;
    reasoning_efforts: string[];
    reasoning_effort?: string;
};

function modelEfforts(model: ObjectValue, field: string): string[] {
    if (model.reasoning_efforts === undefined) return [];
    if (!Array.isArray(model.reasoning_efforts)) throw new Error(field + " must be a string array");
    const efforts = model.reasoning_efforts.map((item, index) =>
        stringValue(item, field + "[" + index + "]"));
    if (new Set(efforts).size !== efforts.length) throw new Error(field + " must not contain duplicates");
    if (efforts.length && model.reasoning_effort !== undefined
        && !efforts.includes(stringValue(model.reasoning_effort, "model.reasoning_effort"))) {
        throw new Error("model.reasoning_effort must be included in reasoning_efforts");
    }
    return efforts;
}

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

function booleanValue(value: unknown, field: string): boolean {
    if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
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

function transportForUrl(value: unknown): string {
    const url = new URL(stringValue(value, "model.active_endpoint"));
    const parsed: unknown = JSON.parse(readFileSync(
        resolve(import.meta.dirname, "../../../configs/model_protocol.json"), "utf8",
    ));
    const registry = objectValue(parsed, "protocol registry");
    if (!Array.isArray(registry.routes)) throw new Error("protocol registry routes must be an array");
    const matches = registry.routes
        .map((entry, index) => objectValue(entry, `protocol.routes[${index}]`))
        .filter(route => route.url
            ? route.url === url.href
            : route.host === url.hostname && typeof route.suffix === "string"
                && url.pathname.endsWith(route.suffix),
    );
    if (matches.length !== 1) throw new Error("model.active_endpoint must resolve exactly one protocol route");
    const protocols = objectValue(registry.protocols, "protocols");
    const protocolKey = stringValue(matches[0].protocol, "protocol route key");
    const transport = objectValue(protocols[protocolKey], "selected protocol").transport_provider;
    return stringValue(transport, "protocol.transport_provider");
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

function sandboxPolicy(
    source: ObjectValue,
    workspacePath: string,
): {
    filesystem_access: FilesystemAccess;
    network_access: NetworkAccess;
    workspace_registry_mode: SandboxRegistryMode;
} {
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
    if (matches.length > 1) {
        throw new Error(`workspace path is duplicated in active conversation: ${workspacePath}`);
    }

    const selected = matches[0]?.access ?? defaultAccess;
    const effective = selected === "default" ? defaultAccess : selected;
    return {
        filesystem_access: effective === "read_only" ? "read_only" : "read_write",
        network_access: effective === "full_access" ? "internet_client" : "none",
        workspace_registry_mode: workspaceRegistryMode,
    };
}

function activeModel(settings: ObjectValue, selectedModelId: string): {
    credential_signature: string;
    url: string;
    reasoning_effort?: string;
    include_thinking_in_history: boolean;
    model_id: string;
    context_limit: number;
    compact_threshold: number;
    compaction_prompt_path: string;
} {
    const activeId = stringValue(selectedModelId, "model_id");
    if (!Array.isArray(settings.model)) throw new Error("model must be an array of tables");
    const matches = settings.model
        .map((value, index) => objectValue(value, `model[${index}]`))
        .filter((model) => model.model_id === activeId);
    if (matches.length === 0) throw new Error(`active_model was not found: ${activeId}`);
    if (matches.length > 1) throw new Error(`active_model is duplicated: ${activeId}`);
    const model = matches[0]!;
    return {
        credential_signature: stringValue(model.credential_id, "model.credential_id"),
        url: stringValue(model.active_endpoint, "model.active_endpoint"),
        ...(model.reasoning_effort === undefined || model.reasoning_effort === null
            ? {} : { reasoning_effort: stringValue(model.reasoning_effort, "model.reasoning_effort") }),
        include_thinking_in_history: model.include_thinking_in_history === undefined
            ? true : booleanValue(model.include_thinking_in_history, "model.include_thinking_in_history"),
        model_id: stringValue(model.model_id, "model.model_id"),
        context_limit: positiveInteger(model.context_limit, "model.context_limit"),
        compact_threshold: integerValue(model.compact_threshold, "model.compact_threshold"),
        compaction_prompt_path: stringValue(model.compaction_prompt_path, "model.compaction_prompt_path"),
    };
}

export async function getActiveModel(runtimeConfigPath: string): Promise<Result<ModelSummary>> {
    const operation = "get_active_model";
    try {
        const { settings } = await settingsFromRuntime(runtimeConfigPath);
        const activeId = stringValue(settings.active_model, "active_model");
        const matches = modelSummaries(settings).filter((model) => model.model_id === activeId);
        if (matches.length === 0) {
            return failure(makeError(operation, "configuration_error", `active_model was not found: ${activeId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: activeId },
            ]));
        }
        if (matches.length > 1) {
            return failure(makeError(operation, "configuration_error", `active_model is duplicated: ${activeId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: activeId },
            ]));
        }
        return success(matches[0]!);
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [
            { runtime_config_path: resolve(runtimeConfigPath) },
        ]));
    }
}

function modelSummaries(settings: ObjectValue): ModelSummary[] {
    if (!Array.isArray(settings.model)) throw new Error("model must be an array of tables");
    return settings.model.map((value, index) => {
        const model = objectValue(value, `model[${index}]`);
        return {
            // HH-V2-LEGACY-20261010: display/DB metadata only; no provider
            // selector is forwarded to the new SessionConfig.
            provider: transportForUrl(model.active_endpoint),
            model_id: stringValue(model.model_id, `model[${index}].model_id`),
            name: stringValue(model.name, `model[${index}].name`),
            credential_signature: stringValue(model.credential_id, `model[${index}].credential_id`),
            context_limit: positiveInteger(model.context_limit, `model[${index}].context_limit`),
            reasoning_efforts: modelEfforts(model, `model[${index}].reasoning_efforts`),
            ...(model.reasoning_effort === undefined ? {}
                : { reasoning_effort: stringValue(model.reasoning_effort, `model[${index}].reasoning_effort`) }),
        };
    });
}

async function settingsFromRuntime(runtimeConfigPath: string): Promise<{ settings: ObjectValue; settingsPath: string }> {
    const runtimePath = resolve(runtimeConfigPath);
    const runtimeSource = parse(await readFile(runtimePath, "utf8")) as ObjectValue;
    const runtime = objectValue(runtimeSource.runtime, "runtime");
    const configDirectoryEntry = objectValue(runtime.config_directory, "runtime.config_directory");
    const configDirectory = configuredPath(runtimePath, configDirectoryEntry.path, "runtime.config_directory.path");
    const settingsPath = join(configDirectory, "settings.toml");
    return { settings: parse(await readFile(settingsPath, "utf8")) as ObjectValue, settingsPath };
}

export async function listModels(runtimeConfigPath: string): Promise<Result<ModelSummary[]>> {
    const operation = "list_models";
    try {
        const { settings } = await settingsFromRuntime(runtimeConfigPath);
        return success(modelSummaries(settings));
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [{ runtime_config_path: resolve(runtimeConfigPath) }]));
    }
}

export async function setActiveModel(
    runtimeConfigPath: string, modelId: string, reasoningEffort: string | null,
): Promise<Result<true>> {
    const operation = "set_active_model";
    try {
        if (typeof modelId !== "string" || modelId.length === 0) {
            return failure(makeError(operation, "validation_error", "model_id must be a non-empty string"));
        }
        if (reasoningEffort !== null
            && (typeof reasoningEffort !== "string" || reasoningEffort.length === 0)) {
            return failure(makeError(operation, "validation_error", "reasoning_effort must be a non-empty string or null"));
        }
        const { settings, settingsPath } = await settingsFromRuntime(runtimeConfigPath);
        const models = modelSummaries(settings);
        const modelIndex = models.findIndex((model) => model.model_id === modelId);
        if (modelIndex < 0) {
            return failure(makeError(operation, "configuration_error", `model was not found: ${modelId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: modelId },
            ]));
        }
        if (models.filter((model) => model.model_id === modelId).length !== 1) {
            return failure(makeError(operation, "configuration_error", `model_id is duplicated: ${modelId}`));
        }
        if (reasoningEffort !== null && !models[modelIndex]?.reasoning_efforts.includes(reasoningEffort)) {
            return failure(makeError(operation, "validation_error", "reasoning_effort is not supported by model", [
                { model_id: modelId, reasoning_effort: reasoningEffort },
            ]));
        }

        const source = await readFile(settingsPath, "utf8");
        const pattern = /^([ \t]*active_model[ \t]*=[ \t]*)("(?:\\.|[^"\r\n])*")([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/m;
        if (!pattern.test(source)) {
            return failure(makeError(operation, "configuration_error", "active_model is missing from settings", [
                { settings_path: settingsPath },
            ]));
        }
        let changed = source;
        if (reasoningEffort !== null) {
            // Keep source edits limited to the selected model table (TOML is not reserialized).
            const headers = [...source.matchAll(/^[ \t]*\[\[model\]\][ \t]*(?:#[^\r\n]*)?(?=\r?$)/gm)];
            if (headers.length !== models.length) {
                return failure(makeError(operation, "configuration_error", "model tables do not match settings", [
                    { settings_path: settingsPath },
                ]));
            }
            const start = headers[modelIndex]?.index;
            if (start === undefined) {
                return failure(makeError(operation, "configuration_error", "selected model table is missing", [
                    { settings_path: settingsPath, model_id: modelId },
                ]));
            }
            const end = headers[modelIndex + 1]?.index ?? source.length;
            let section = source.slice(start, end);
            const effortLine = /^([ \t]*reasoning_effort[ \t]*=[ \t]*)(?:"(?:\\.|[^"\r\n])*"|'[^'\r\n]*')([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/m;
            if (effortLine.test(section)) {
                section = section.replace(effortLine, (_match, prefix: string, suffix: string) =>
                    `${prefix}${JSON.stringify(reasoningEffort)}${suffix}`);
            } else {
                const firstLineEnd = section.indexOf("\n");
                if (firstLineEnd < 0) {
                    return failure(makeError(operation, "configuration_error", "invalid model table", [
                        { settings_path: settingsPath, model_id: modelId },
                    ]));
                }
                const newline = source.includes("\r\n") ? "\r\n" : "\n";
                section = section.slice(0, firstLineEnd + 1)
                    + `reasoning_effort = ${JSON.stringify(reasoningEffort)}${newline}`
                    + section.slice(firstLineEnd + 1);
            }
            changed = source.slice(0, start) + section + source.slice(end);
        }
        changed = changed.replace(pattern, (_match, prefix: string, _old: string, suffix: string) =>
            `${prefix}${JSON.stringify(modelId)}${suffix}`);
        if (changed !== source) await writeFile(settingsPath, changed, "utf8");
        return success(true);
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [
            { runtime_config_path: resolve(runtimeConfigPath), model_id: modelId },
        ]));
    }
}

export async function mapStaticConfig(input: MapStaticConfigInput): Promise<Result<StaticSessionConfig>> {
    const operation = "map_static_config";
    if (
        typeof input.workspace_path !== "string"
        || input.workspace_path.length === 0
        || input.workspace_path.includes("\0")
    ) {
        return failure(makeError(operation, "validation_error", "workspace_path must be a non-empty path"));
    }
    if (
        typeof input.runtime_config_path !== "string"
        || input.runtime_config_path.length === 0
        || input.runtime_config_path.includes("\0")
    ) {
        return failure(makeError(operation, "validation_error", "runtime_config_path must be a non-empty path"));
    }
    if (typeof input.model_id !== "string" || input.model_id.length === 0) {
        return failure(makeError(operation, "validation_error", "model_id must be a non-empty string"));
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
        const model = activeModel(settings, input.model_id);
        const policy = sandboxPolicy(conversation, input.workspace_path);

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
        if (!Array.isArray(toolDefinitions)) {
            throw new Error("tool_definitions_path must contain a JSON array");
        }

        return success({
            model: {
                id: model.model_id, url: model.url,
                credential_signature: model.credential_signature,
                ...(model.reasoning_effort ? { reasoning_effort: model.reasoning_effort } : {}),
            },
            protocol: {
                registry_path: resolve(import.meta.dirname, "../../../configs/model_protocol.json"),
                include_thinking_in_history: model.include_thinking_in_history,
            },
            conversation: { compaction_prompt: compactionPrompt },
            tools: {
                definitions: toolDefinitions,
                result_timeout_ms: integerValue(runtime.tool_result_timeout_ms, "runtime.tool_result_timeout_ms", true),
            },
            context: {
                limit_tokens: model.context_limit, compact_threshold_tokens: model.compact_threshold,
            },
            runtime: {
                workspace_path: input.workspace_path, settings_path: runtimeConfigPath,
                filesystem_access: policy.filesystem_access, network_access: policy.network_access,
                workspace_registry_mode: policy.workspace_registry_mode,
                traverse_ancestors: true,
                session_timeout_ms: integerValue(runtime.session_timeout_ms, "runtime.session_timeout_ms", true),
            },
        });
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [{
            runtime_config_path: runtimeConfigPath,
            workspace_path: input.workspace_path,
        }]));
    }
}

export async function buildSessionConfig(input: BuildSessionConfigInput): Promise<Result<SessionConfig>> {
    const operation = "build_session_config";
    if (!Array.isArray(input.history)) {
        return failure(makeError(operation, "validation_error", "history must be an array"));
    }
    if (typeof input.session_current !== "object" || input.session_current === null || Array.isArray(input.session_current)) {
        return failure(makeError(operation, "validation_error", "session_current must be an object"));
    }
    const mapped = await mapStaticConfig(input);
    if (mapped.error !== null) return failure(mapped.error);
    const includeThinking = mapped.value.protocol.include_thinking_in_history ?? true;
    return success({
        ...mapped.value,
        conversation: {
            ...mapped.value.conversation,
            history: projectThinkingHistory(input.history, includeThinking),
            current: projectThinkingCurrent(objectValue(input.session_current, "session_current"), includeThinking),
        },
    });
}
