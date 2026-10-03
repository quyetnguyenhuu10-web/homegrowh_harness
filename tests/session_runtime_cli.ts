import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
    type PluginHandle,
    type HHError,
    PluginRegistry,
    normalize_error,
} from "@hh/plugin-loader";

import { runWithStreams } from "./session_runtime_cli/lifecycle.ts";
import { ToolApprovalGate } from "./session_runtime_cli/approval.ts";
import { RuntimeActivity } from "./session_runtime_cli/activity.ts";
import { driveSession, type CommandResult } from "./session_runtime_cli/driver.ts";
import { workspaceRegistryMode } from "./session_runtime_cli/config.ts";
import type { SandboxRegistryMode } from "../plugins/session-api/src/commands.ts";

type RuntimeHandle = {
    runtime_id: number | bigint;
};

type RuntimeCloseResult = {
    code: number | null;
    signal: string | null;
};

type DisplayEvent = {
    source?: unknown;
    type?: unknown;
    data?: unknown;
};

type CliConfig = {
    runtime_config_path: string;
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
    workspace_registry_mode?: SandboxRegistryMode;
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
    const args = process.argv.slice(2);
    const [settingsPath, credentialSignature, rawApiKey, ...extra] = args;
    if (
        extra.length !== 0
        || typeof settingsPath !== "string" || settingsPath.length === 0
        || typeof credentialSignature !== "string" || credentialSignature.length === 0
        || typeof rawApiKey !== "string" || rawApiKey.length === 0
    ) {
        const safeArgv = args.map((value, index) => index < 2
            ? value
            : `<redacted:${value.length} chars>`);
        const error: HHError = {
            source: "session_runtime_cli",
            operation: "credential_arguments",
            type: "configuration_error",
            message: "Expected exactly 3 non-empty credential arguments",
            data: [{
                usage: "node --experimental-strip-types tests/session_runtime_cli.ts <settings_path> <credential_signature> <raw_api_key>",
                argc: args.length,
                argv: safeArgv,
            }],
            causes: [],
        };
        throw error;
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

function objectValue(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function wrapLines(text: string, width: number): string[] {
    if (width <= 0) return [""];
    const lines: string[] = [];
    for (const sourceLine of text.replace(/\r/g, "").split("\n")) {
        const characters = Array.from(sourceLine);
        if (characters.length === 0) {
            lines.push("");
            continue;
        }
        for (let offset = 0; offset < characters.length; offset += width) {
            lines.push(characters.slice(offset, offset + width).join(""));
        }
    }
    return lines;
}

class SplitTerminal {
    #model = "";
    #rawEntries: string[] = [];
    #modelMode: "reasoning" | "content" | null = null;
    #active = false;
    readonly #onResize = (): void => this.#render();

    start(): void {
        if (this.#active) return;
        this.#active = true;
        if (process.stdout.isTTY) {
            process.stdout.write("\u001b[?1049h\u001b[?25l\u001b[2J\u001b[H");
            process.stdout.on("resize", this.#onResize);
            this.#render();
        }
    }

    stop(): void {
        if (!this.#active) return;
        if (process.stdout.isTTY) {
            process.stdout.off("resize", this.#onResize);
            process.stdout.write("\u001b[?25h\u001b[?1049l");
        }
        this.#active = false;
    }

    reasoning(text: string): void {
        this.#appendModel("reasoning", text);
    }

    content(text: string): void {
        this.#appendModel("content", text);
    }

    tool(toolCall: unknown): void {
        const call = objectValue(toolCall);
        const fn = objectValue(call?.function);
        const name = typeof fn?.name === "string" ? fn.name : "unknown";
        const args = typeof fn?.arguments === "string"
            ? fn.arguments
            : fn?.arguments === undefined
                ? ""
                : dumpJson(fn.arguments);
        if (this.#model.length !== 0 && !this.#model.endsWith("\n")) this.#model += "\n";
        this.#model += `[tool] ${name}`;
        if (args.length !== 0) this.#model += ` ${args}`;
        this.#model += "\n";
        this.#modelMode = null;
        this.#render();
    }

    raw(value: unknown, label?: string): void {
        const body = typeof value === "string" ? value : dumpJson(value);
        this.#rawEntries.push(label === undefined ? body : `${label}\n${body}`);
        if (this.#rawEntries.length > 200) {
            this.#rawEntries.splice(0, this.#rawEntries.length - 200);
        }
        this.#render();
    }

    #appendModel(mode: "reasoning" | "content", text: string): void {
        if (text.length === 0) return;
        if (this.#modelMode !== mode) {
            if (this.#model.length !== 0 && !this.#model.endsWith("\n")) this.#model += "\n";
            this.#model += mode === "reasoning" ? "[reasoning] " : "[content] ";
            this.#modelMode = mode;
        }
        this.#model += text;
        this.#render();
    }

    #render(): void {
        if (!this.#active) return;
        if (!process.stdout.isTTY) return;

        const columns = Math.max(process.stdout.columns ?? 120, 40);
        const rows = Math.max(process.stdout.rows ?? 30, 8);
        const leftWidth = Math.max(20, Math.floor((columns - 1) * 0.6));
        const rightWidth = Math.max(12, columns - leftWidth - 1);
        const bodyRows = rows - 2;

        const leftLines = wrapLines(this.#model, leftWidth);
        const rightLines = wrapLines(this.#rawEntries.join("\n\n"), rightWidth);
        const visibleLeft = leftLines.slice(-bodyRows);
        const visibleRight = rightLines.slice(-bodyRows);

        let frame = "\u001b[H";
        frame += `${"MODEL / TOOL".padEnd(leftWidth)}│${"RAW EVENTS".padEnd(rightWidth)}\n`;
        frame += `${"─".repeat(leftWidth)}┼${"─".repeat(rightWidth)}\n`;
        for (let row = 0; row < bodyRows; ++row) {
            const left = visibleLeft[row] ?? "";
            const right = visibleRight[row] ?? "";
            frame += `\u001b[2K${left.padEnd(leftWidth)}│${right.padEnd(rightWidth)}`;
            if (row + 1 < bodyRows) frame += "\n";
        }
        process.stdout.write(frame);
    }
}

function projectModelEvent(terminal: SplitTerminal, event: DisplayEvent): void {
    if (event.source === "provider" && event.type === "data") {
        const data = objectValue(event.data);
        if (data?.phase !== "request" || typeof data.raw !== "string" || data.raw === "[DONE]") return;
        let payload: unknown;
        try {
            payload = JSON.parse(data.raw);
        } catch {
            return;
        }
        const root = objectValue(payload);
        if (!Array.isArray(root?.choices)) return;
        for (const choiceValue of root.choices) {
            const choice = objectValue(choiceValue);
            const delta = objectValue(choice?.delta);
            if (delta === null) continue;
            if (typeof delta.reasoning_content === "string") terminal.reasoning(delta.reasoning_content);
            if (typeof delta.content === "string") terminal.content(delta.content);
        }
        return;
    }

    if (event.source === "sessions" && event.type === "tool_call") {
        const data = objectValue(event.data);
        if (data !== null && Object.hasOwn(data, "tool_call")) terminal.tool(data.tool_call);
    }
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
    input: CliConfig,
    runtimeSettingsPath: string,
): Promise<Record<string, unknown>> {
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
        settings_path: runtimeSettingsPath,
        sandbox_config: {
            read_only: input.sandbox_config.read_only ?? [],
            read_write: input.sandbox_config.read_write ?? [],
            network: input.sandbox_config.network,
        },
        workspace_registry_mode: workspaceRegistryMode(input.workspace_registry_mode),
    };
}

async function pluginCall<T>(
    plugin: PluginHandle,
    terminal: SplitTerminal,
    name: string,
    ...args: unknown[]
): Promise<T> {
    const invoked = await plugin.call(name, ...args);
    if (invoked.error !== null) {
        const queued = await plugin.call("get_error");
        if (queued.error === null && Array.isArray(queued.value)) {
            for (const error of queued.value) {
                terminal.raw(error, "[plugin_error]");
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
                terminal.raw(error, "[plugin_error]");
            }
        }
        throw result.error;
    }
    return result.value as T;
}

async function streamEvents(
    sessionApi: PluginHandle,
    runtimeId: number | bigint,
    terminal: SplitTerminal,
    activity: RuntimeActivity,
): Promise<void> {
    for (; ;) {
        const raw = await pluginCall<unknown | null>(
            sessionApi,
            terminal,
            "stream_event",
            runtimeId,
        );
        if (raw === null) {
            activity.close();
            return;
        }

        const event = await pluginCall<DisplayEvent>(
            sessionApi,
            terminal,
            "parse_event",
            raw,
        );
        activity.event(event);
        projectModelEvent(terminal, event);
        terminal.raw(event);
    }
}

async function streamErrors(
    sessionApi: PluginHandle,
    runtimeId: number | bigint,
    terminal: SplitTerminal,
): Promise<void> {
    for (; ;) {
        const raw = await pluginCall<unknown | null>(
            sessionApi,
            terminal,
            "stream_error",
            runtimeId,
        );
        if (raw === null) {
            return;
        }

        terminal.raw(raw, "[runtime_error]");
    }
}

async function runSession(
    sessionApi: PluginHandle,
    runtimeId: number | bigint,
    config: Record<string, unknown>,
    terminal: SplitTerminal,
    activity: RuntimeActivity,
): Promise<void> {
    let nextCommandId = 1;
    const command = (apiName: string, ...args: unknown[]): Promise<CommandResult> =>
        pluginCall<CommandResult>(sessionApi, terminal, apiName, runtimeId, nextCommandId++, ...args);
    const approvals = new ToolApprovalGate(process.stdin, process.env.HH_TEST_AUTO_APPROVE_TOOLS === "1",
        value => terminal.raw(value, "[waiting_for_approval]"), () => activity.notify());
    try {
        await driveSession(command, config, activity, approvals);
    } finally { approvals.close(); }
}

async function main(): Promise<void> {
    const terminal = new SplitTerminal();
    let failure: HHError | null = null;
    terminal.start();
    try {
        const pluginRegistry = new PluginRegistry();
        const loadedSessionApi = await pluginRegistry.load(sessionApiManifest);
        if (loadedSessionApi.error !== null) {
            terminal.raw(loadedSessionApi.error, "[plugin_load_error]");
            throw loadedSessionApi.error;
        }

        const sessionApi = loadedSessionApi.value;
        const credential = credentialArguments();
        const input = await loadJson(configPath) as CliConfig;
        workspaceRegistryMode(input.workspace_registry_mode);
        if (typeof input.runtime_config_path !== "string" || input.runtime_config_path.length === 0
            || input.runtime_config_path.includes("\0")) {
            throw {
                source: "session_runtime_cli", operation: "load_runtime_config", type: "configuration_error",
                message: "runtime_config_path must be a non-empty path",
                data: [{ path: configPath, field: "runtime_config_path", value: input.runtime_config_path ?? null }],
                causes: [],
            } satisfies HHError;
        }
        const runtimeSettingsPath = resolve(dirname(configPath), input.runtime_config_path);
        await pluginCall<true>(
            sessionApi,
            terminal,
            "set_credential",
            runtimeSettingsPath,
            credential.credential_signature,
            credential.raw_api_key,
        );
        const opened = await pluginCall<RuntimeHandle>(
            sessionApi,
            terminal,
            "open_runtime",
            runtimeSettingsPath,
        );
        const activity = new RuntimeActivity();
        const observeFailure = (error: unknown): never => { activity.fail(error); throw error; };
        const eventStream = streamEvents(sessionApi, opened.runtime_id, terminal, activity).catch(observeFailure);
        const errorStream = streamErrors(sessionApi, opened.runtime_id, terminal).catch(observeFailure);

        const completed = await runWithStreams(
            [eventStream, errorStream],
            async () => {
                const config = await loadRuntimeConfig(credential, input, runtimeSettingsPath);
                await runSession(sessionApi, opened.runtime_id, config, terminal, activity);
            },
            () => pluginCall<RuntimeCloseResult>(
                sessionApi,
                terminal,
                "close_runtime",
                opened.runtime_id,
            ),
        );
        if (completed.error !== null) throw completed.error;
        const exit = completed.value!;

        terminal.raw(
            `runtime exited: code=${exit.code} signal=${exit.signal}`,
            "[runtime]",
        );
        if (exit.code !== 0) {
            process.exitCode = exit.code ?? 1;
        }
    } catch (error) {
        failure = normalize_error(error, {
            source: "session_runtime_cli", operation: "main",
        });
        process.exitCode = 1;
        terminal.raw(failure, "[cli_error]");
    } finally {
        terminal.stop();
    }
    if (failure !== null) process.stderr.write(`[cli_error]\n${dumpJson(failure)}\n`);
}

await main();
