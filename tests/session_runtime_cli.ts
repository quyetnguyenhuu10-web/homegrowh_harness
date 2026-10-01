import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
    type PluginHandle,
    PluginRegistry,
} from "@hh/plugin-loader";

type SessionState =
    | "request"
    | "response"
    | "tool"
    | "finished"
    | "closed";

type RuntimeHandle = {
    runtime_id: number | bigint;
};

type CommandResult = {
    command_id: number | bigint;
    state: SessionState | "unregistered";
    result: unknown;
};

type RuntimeCloseResult = {
    code: number | null;
    signal: string | null;
};

type CliConfig = {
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
    refresh_workspace?: boolean;
    sandbox_config: {
        read_only?: string[];
        read_write?: string[];
        network: "none" | "internet_client";
    };
};

const testsDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(testsDirectory, "..");
const sessionApiManifest = resolve(
    repositoryRoot,
    "plugins",
    "session-api",
    "plugin.json",
);
const configPath = resolve(testsDirectory, "session.json");

type CredentialArguments = {
    settings_path: string;
    credential_signature: string;
    raw_api_key: string;
};

function credentialArguments(): CredentialArguments {
    const [settingsPath, credentialSignature, rawApiKey, ...extra] = process.argv.slice(2);
    if (
        extra.length !== 0
        || typeof settingsPath !== "string" || settingsPath.length === 0
        || typeof credentialSignature !== "string" || credentialSignature.length === 0
        || typeof rawApiKey !== "string" || rawApiKey.length === 0
    ) {
        throw new Error(
            "usage: session_runtime_cli.ts <settings_path> <credential_signature> <raw_api_key>",
        );
    }

    return {
        settings_path: settingsPath,
        credential_signature: credentialSignature,
        raw_api_key: rawApiKey,
    };
}

function dumpJson(value: unknown): string {
    return JSON.stringify(
        value,
        (_, current: unknown) => {
            if (typeof current !== "bigint") {
                return current;
            }

            if (
                current >= BigInt(Number.MIN_SAFE_INTEGER) &&
                current <= BigInt(Number.MAX_SAFE_INTEGER)
            ) {
                return Number(current);
            }

            return current.toString();
        },
        4,
    );
}

async function loadJson(path: string): Promise<unknown> {
    return JSON.parse(await readFile(path, "utf8"));
}

async function jsonValueOrFile(value: unknown): Promise<unknown> {
    if (typeof value !== "string") {
        return value;
    }

    return loadJson(value);
}

function tomlString(block: string, field: string): string | null {
    const match = block.match(new RegExp(
        `^[ \\t]*${field}[ \\t]*=[ \\t]*"((?:[^"\\\\]|\\\\.)*)"[ \\t]*$`,
        "m",
    ));
    return match === null ? null : JSON.parse(`"${match[1]}"`) as string;
}

async function loadEndpoint(
    settingsPath: string,
    modelId: string,
): Promise<string> {
    const source = await readFile(settingsPath, "utf8");
    let endpoint: string | null = null;
    for (const block of source.split(/^[ \t]*\[\[model\]\][ \t]*$/m).slice(1)) {
        if (tomlString(block, "model_id") === modelId) {
            if (endpoint !== null) {
                throw new Error(
                    `model_id is duplicated in settings: ${modelId}`,
                );
            }
            endpoint = tomlString(block, "endpoint");
            if (endpoint === null) {
                throw new Error(
                    `model endpoint is missing in settings: model_id=${modelId}`,
                );
            }
        }
    }

    if (endpoint === null) {
        throw new Error(
            `model_id was not found in settings: ${modelId}`,
        );
    }
    return endpoint;
}

async function loadRuntimeConfig(
    credential: CredentialArguments,
): Promise<Record<string, unknown>> {
    const input = await loadJson(configPath) as CliConfig;

    return {
        credential_signature: credential.credential_signature,
        history: await jsonValueOrFile(input.history ?? []),
        session_current: await jsonValueOrFile(input.session_current),
        tool_definitions: await jsonValueOrFile(input.tool_definitions),
        provider: input.provider,
        endpoint: await loadEndpoint(
            credential.settings_path,
            input.model_id,
        ),
        model_id: input.model_id,
        context_limit: input.context_limit,
        compact_threshold: input.compact_threshold,
        tool_result_timeout_ms: input.tool_result_timeout_ms ?? -1,
        session_timeout_ms: input.session_timeout_ms ?? -1,
        compaction_prompt: await readFile(
            input.compaction_prompt_path,
            "utf8",
        ),
        workspace_path: input.workspace_path,
        settings_path: credential.settings_path,
        sandbox_config: {
            read_only: input.sandbox_config.read_only ?? [],
            read_write: input.sandbox_config.read_write ?? [],
            network: input.sandbox_config.network,
        },
        refresh_workspace: input.refresh_workspace ?? false,
    };
}

async function pluginCall<T>(
    plugin: PluginHandle,
    name: string,
    ...args: unknown[]
): Promise<T> {
    const invoked = await plugin.call(name, ...args);
    if (invoked.error !== null) {
        const queued = await plugin.call("get_error");
        if (queued.error === null && Array.isArray(queued.value)) {
            for (const error of queued.value) {
                console.error("[plugin_error]", error);
            }
        }
        throw invoked.error;
    }

    const result = invoked.value as {
        value: T | null;
        error: unknown | null;
    };
    if (result.error !== null) {
        const queued = await plugin.call("get_error");
        if (queued.error === null && Array.isArray(queued.value)) {
            for (const error of queued.value) {
                console.error("[plugin_error]", error);
            }
        }
        throw result.error;
    }
    return result.value as T;
}

async function streamEvents(
    sessionApi: PluginHandle,
    runtimeId: number | bigint,
): Promise<void> {
    for (; ;) {
        const raw = await pluginCall<unknown | null>(
            sessionApi,
            "stream_event",
            runtimeId,
        );
        if (raw === null) {
            return;
        }

        const event = await pluginCall<unknown>(
            sessionApi,
            "parse_event",
            raw,
        );
        console.log(dumpJson(event));
    }
}

async function streamErrors(
    sessionApi: PluginHandle,
    runtimeId: number | bigint,
): Promise<void> {
    for (; ;) {
        const raw = await pluginCall<unknown | null>(
            sessionApi,
            "stream_error",
            runtimeId,
        );
        if (raw === null) {
            return;
        }

        const event = await pluginCall<unknown>(
            sessionApi,
            "parse_event",
            raw,
        );
        console.error("[runtime_error]", dumpJson(event));
    }
}

async function runSession(
    sessionApi: PluginHandle,
    runtimeId: number | bigint,
    config: Record<string, unknown>,
): Promise<void> {
    let nextCommandId = 1;

    const command = async (
        apiName: string,
        ...args: unknown[]
    ): Promise<CommandResult> => {
        const commandId = nextCommandId++;
        const result = await pluginCall<CommandResult>(
            sessionApi,
            apiName,
            runtimeId,
            commandId,
            ...args,
        );
        return result;
    };

    let state = (
        await command("register_session", config)
    ).state as SessionState;

    while (state !== "finished") {
        switch (state) {
            case "request":
                await command("declare_request");
                state = (await command("run_request")).state as SessionState;
                break;

            case "response":
                await command("declare_response");
                state = (await command("run_response")).state as SessionState;
                break;

            case "tool":
                await command("declare_tool");
                state = (await command("run_tool")).state as SessionState;
                break;

            case "closed":
                throw new Error(
                    "runtime entered closed state before finished",
                );
        }
    }

    const closed = await command("close");
    if (closed.state !== "closed") {
        throw new Error(
            `close returned unexpected state: ${closed.state}`,
        );
    }
}

const pluginRegistry = new PluginRegistry();
const loadedSessionApi = await pluginRegistry.load(sessionApiManifest);
if (loadedSessionApi.error !== null) {
    throw loadedSessionApi.error;
}

const sessionApi = loadedSessionApi.value;
const credential = credentialArguments();
await pluginCall<true>(
    sessionApi,
    "set_credential",
    credential.settings_path,
    credential.credential_signature,
    credential.raw_api_key,
);
const opened = await pluginCall<RuntimeHandle>(
    sessionApi,
    "open_runtime",
    credential.settings_path,
);
const eventStream = streamEvents(sessionApi, opened.runtime_id);
const errorStream = streamErrors(sessionApi, opened.runtime_id);

let exit: RuntimeCloseResult;
try {
    const config = await loadRuntimeConfig(credential);
    await runSession(sessionApi, opened.runtime_id, config);
} finally {
    exit = await pluginCall<RuntimeCloseResult>(
        sessionApi,
        "close_runtime",
        opened.runtime_id,
    );
}
await eventStream;
await errorStream;

console.error(
    `runtime exited: code=${exit.code} signal=${exit.signal}`,
);

if (exit.code !== 0) {
    process.exitCode = exit.code ?? 1;
}
