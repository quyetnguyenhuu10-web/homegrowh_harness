// @shared-leaf-reason: Secure executable requirements, child-process credential dispatch and exact validation must be one operation owner reused by the runtime and stable direct credential imports; no Session policy or user state is stored here.
// @shared-leaf-alternatives: Keeping executable resolution and child-process dispatch in independent leaves forces compatibility imports through another Public API or duplicates security-sensitive parsing. Independent adapters inject the same canonical HHError operations without adding shared-to-shared dependencies.
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve as resolveExecutablePath } from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { parse } from "smol-toml";
import type { HHError, Result } from "./error.contract.js";
import type { RuntimeExecutable } from "./settings.contract.js";

type ErrorOperations = {
  success<T>(value: T): Result<T>;
  failure(error: HHError): Result<never>;
  makeError(operation: string, type: string, message: string, data?: unknown[], causes?: HHError[]): HHError;
  normalizeError(value: unknown, operation: string, type: string, data?: unknown[]): HHError;
  isHHError(value: unknown): value is HHError;
};

/** One process/credential implementation; Public owners supply their canonical error operations. */
export function createCredentialRuntime(operations: ErrorOperations) {
const success = <T>(value: T): Result<T> => operations.success(value);
const failure = (error: HHError): Result<never> => operations.failure(error);
const makeError = (...args: Parameters<ErrorOperations["makeError"]>): HHError => operations.makeError(...args);
const normalizeError = (...args: Parameters<ErrorOperations["normalizeError"]>): HHError => operations.normalizeError(...args);
const isHHError = (value: unknown): value is HHError => operations.isHHError(value);

type RuntimeTable = Record<string, unknown>;
function isRuntimeTable(value: unknown): value is RuntimeTable {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArguments(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((argument: unknown) =>
        typeof argument === "string" && !argument.includes("\0"));
}



// Native Session and credential launch both resolve a checked executable path
// and explicit multicall arguments from their trusted runtime configuration.
async function runtimeExecutableRequirement(
    settingsPath: string,
    field: string,
    role: string,
): Promise<Result<RuntimeExecutable>> {
    const located = await runtimeRequirement(settingsPath, field);
    if (located.error !== null) return failure(located.error);
    try {
        const source = await readFile(settingsPath, "utf8");
        const settings = parse(source) as Record<string, unknown>;
        const runtime = settings.runtime;
        if (!isRuntimeTable(runtime) || !isRuntimeTable(runtime[field])) {
            return failure(makeError("load_runtime_requirements", "configuration_error",
                `runtime.${field} must be a table`, [{ path: settingsPath, field: `runtime.${field}` }]));
        }
        const entry = runtime[field];
        const raw = entry.arguments;
        if (raw !== undefined && !isArguments(raw)) {
            return failure(makeError("load_runtime_requirements", "configuration_error",
                `runtime.${field}.arguments must be an array of strings without NUL`,
                [{ path: settingsPath, field: `runtime.${field}.arguments`, value: raw }]));
        }
        const configuredPath = located.value;
        const name = basename(configuredPath).toLowerCase();
        const legacyName = `${role}.exe`;
        const redirect = raw === undefined &&
            (name === legacyName || name === "homegrowth_harness.exe");
        return success({
            path: redirect ? join(dirname(configuredPath), "homegrowth_harness.exe") : configuredPath,
            arguments: raw === undefined
                ? (redirect ? ["--", role] : [])
                : [...raw],
        });
    } catch (error) {
        return failure(normalizeError(error, "load_runtime_requirements", "configuration_error",
            [{ path: settingsPath, field: `runtime.${field}.arguments` }]));
    }
}

async function runtimeRequirement(
    settingsPath: string,
    field: string,
): Promise<Result<string>> {
    if (
        typeof settingsPath !== "string"
        || settingsPath.length === 0
        || settingsPath.includes("\0")
    ) {
        return failure(makeError(
            "load_runtime_requirements",
            "validation_error",
            "settings_path must be a non-empty path",
            [{ path: settingsPath }],
        ));
    }

    try {
        const source = await readFile(settingsPath, "utf8");
        const settings = parse(source) as Record<string, unknown>;
        const block = settings.runtime;
        if (typeof block !== "object" || block === null || Array.isArray(block)) {
            return failure(makeError(
                "load_runtime_requirements",
                "configuration_error",
                "runtime table is required",
                [{ path: settingsPath, field: "runtime" }],
            ));
        }

        const entry = isRuntimeTable(block) ? block[field] : undefined;
        if (!isRuntimeTable(entry)) {
            return failure(makeError(
                "load_runtime_requirements",
                "configuration_error",
                `runtime.${field} is required`,
                [{ path: settingsPath, field: `runtime.${field}` }],
            ));
        }

        const configured = entry.path;
        if (typeof configured !== "string" || configured.length === 0) {
            return failure(makeError(
                "load_runtime_requirements",
                "configuration_error",
                `runtime.${field}.path is required`,
                [{ path: settingsPath, field: `runtime.${field}.path` }],
            ));
        }

        return success(
            isAbsolute(configured)
                ? configured
                : resolveExecutablePath(dirname(settingsPath), configured),
        );
    } catch (error) {
        return failure(normalizeError(
            error,
            "load_runtime_requirements",
            "configuration_error",
            [{ path: settingsPath, field: `runtime.${field}.path` }],
        ));
    }
}

function parseResult(raw: string): Result<true> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return failure(normalizeError(
            error,
            "set_credential",
            "protocol_error",
            [{ api: "JSON.parse", output_bytes: Buffer.byteLength(raw) }],
        ));
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return failure(makeError(
            "set_credential",
            "protocol_error",
            "Credential executable result must be an object",
        ));
    }

    const value: unknown = Reflect.get(parsed, "value");
    const error: unknown = Reflect.get(parsed, "error");
    if (isHHError(error) && error.type === "success" && value === true) return success(true);
    if (isHHError(error) && error.type !== "success") return failure(error);
    return failure(makeError(
        "set_credential",
        "protocol_error",
        "Credential executable returned an invalid Result envelope",
        [{ error_is_hh_error: isHHError(error) }],
    ));
}

function runCredential(
    executable: RuntimeExecutable,
    credentialSignature: string,
    secretValue: string,
): Promise<Result<true>> {
    return new Promise((resolve) => {
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(executable.path, executable.arguments, {
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
            });
        } catch (error) {
            resolve(failure(normalizeError(
                error,
                "set_credential",
                "system_error",
                [{ api: "child_process.spawn", path: executable.path }],
            )));
            return;
        }

        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let input: Buffer | null = null;
        let settled = false;
        const wipeInput = () => {
            if (input === null) return;
            input.fill(0);
            input = null;
        };
        const finish = (result: Result<true>) => {
            if (settled) return;
            settled = true;
            wipeInput();
            resolve(result);
        };

        child.stdout.on("data", (chunk: Buffer | string) => {
            stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        child.stderr.on("data", (chunk: Buffer | string) => {
            stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        child.once("error", (error) => {
            finish(failure(normalizeError(
                error,
                "set_credential",
                "system_error",
                [{ api: "ChildProcess", event: "error", path: executable.path }],
            )));
        });
        child.stdin.once("error", (error) => {
            finish(failure(normalizeError(
                error,
                "set_credential",
                "system_error",
                [{ api: "ChildProcess.stdin", event: "error", path: executable.path }],
            )));
            child.stdin.destroy();
        });
        child.once("close", (code, signal) => {
            const output = Buffer.concat(stdout).toString("utf8");
            if (code === 0 && signal === null) {
                finish(parseResult(output));
                return;
            }
            const diagnostic = Buffer.concat(stderr).toString("utf8");
            if (diagnostic.length !== 0) {
                try {
                    const parsed: unknown = JSON.parse(diagnostic);
                    if (isHHError(parsed)) return finish(failure(parsed));
                    const native = parseResult(diagnostic);
                    if (native.error !== null && native.error.source !== "session_api") {
                        finish(failure(native.error));
                        return;
                    }
                } catch { /* Non-JSON stderr is not an HHError; report exit metadata. */ }
            }
            finish(failure(makeError(
                "set_credential",
                "process_error",
                "Credential executable exited unsuccessfully",
                [{ path: executable.path, exit_code: code, signal,
                    stdout_bytes: Buffer.byteLength(output),
                    stderr_bytes: Buffer.byteLength(diagnostic) }],
            )));
        });

        try {
            input = Buffer.from(JSON.stringify({
                operation: "set",
                signature: credentialSignature,
                value: secretValue,
            }), "utf8");
            child.stdin.end(input, wipeInput);
        } catch (error) {
            finish(failure(normalizeError(
                error,
                "set_credential",
                "system_error",
                [{ api: "ChildProcess.stdin.end", path: executable.path }],
            )));
            child.stdin.destroy();
        }
    });
}


async function setCredential(
    settingsPath: string, credentialSignature: string, rawApiKey: string,
): Promise<Result<true>> {
    if (typeof credentialSignature !== "string" || credentialSignature.length === 0)
        return failure(makeError("set_credential", "validation_error",
            "credential_signature must be a non-empty string", [{ field: "credential_signature" }]));
    if (typeof rawApiKey !== "string" || rawApiKey.length === 0)
        return failure(makeError("set_credential", "validation_error",
            "raw_api_key must be a non-empty string", [{ field: "raw_api_key" }]));
    const executable = await runtimeExecutableRequirement(settingsPath, "credential_executable", "credential");
    return executable.error === null
        ? runCredential(executable.value, credentialSignature, rawApiKey)
        : failure(executable.error);
}


return {runtimeExecutableRequirement, runtimeRequirement, runCredential, setCredential};
}
