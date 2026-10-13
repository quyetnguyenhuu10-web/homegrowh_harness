import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import {
    failure,
    isHHError,
    makeError,
    normalizeError,
    success,
    type Result,
} from "./error.js";
import { runtimeRequirement } from "./settings.js";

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

    const value = Reflect.get(parsed, "value");
    const error = Reflect.get(parsed, "error");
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
    executable: string,
    credentialSignature: string,
    secretValue: string,
): Promise<Result<true>> {
    return new Promise((resolve) => {
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(executable, [], {
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
            });
        } catch (error) {
            resolve(failure(normalizeError(
                error,
                "set_credential",
                "system_error",
                [{ api: "child_process.spawn", path: executable }],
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
                [{ api: "ChildProcess", event: "error", path: executable }],
            )));
        });
        child.stdin.once("error", (error) => {
            finish(failure(normalizeError(
                error,
                "set_credential",
                "system_error",
                [{ api: "ChildProcess.stdin", event: "error", path: executable }],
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
                const native = parseResult(diagnostic);
                if (native.error !== null && native.error.source !== "session_api") {
                    finish(failure(native.error));
                    return;
                }
            }
            finish(failure(makeError(
                "set_credential",
                "process_error",
                "Credential executable exited unsuccessfully",
                [{ path: executable, exit_code: code, signal,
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
                [{ api: "ChildProcess.stdin.end", path: executable }],
            )));
            child.stdin.destroy();
        }
    });
}

export async function setCredential(
    settingsPath: string,
    credentialSignature: string,
    rawApiKey: string,
): Promise<Result<true>> {
    if (typeof credentialSignature !== "string" || credentialSignature.length === 0) {
        return failure(makeError(
            "set_credential",
            "validation_error",
            "credential_signature must be a non-empty string",
            [{ field: "credential_signature" }],
        ));
    }
    if (typeof rawApiKey !== "string" || rawApiKey.length === 0) {
        return failure(makeError(
            "set_credential",
            "validation_error",
            "raw_api_key must be a non-empty string",
            [{ field: "raw_api_key" }],
        ));
    }

    const executable = await runtimeRequirement(
        settingsPath,
        "credential_executable",
    );
    return executable.error === null
        ? runCredential(executable.value, credentialSignature, rawApiKey)
        : failure(executable.error);
}
