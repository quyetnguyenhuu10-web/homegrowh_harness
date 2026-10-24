import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { parse } from "smol-toml";

import {
    failure,
    makeError,
    normalizeError,
    success,
    type Result,
} from "./error.shared_leaf.js";

type RuntimeTable = Record<string, unknown>;
function isRuntimeTable(value: unknown): value is RuntimeTable {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArguments(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((argument: unknown) =>
        typeof argument === "string" && !argument.includes("\0"));
}

export type RuntimeExecutable = { path: string; arguments: string[] };

// Only Session runtime launch uses this structured locator. Credential
// path-only lookup and its original invocation remain unchanged.
export async function runtimeExecutableRequirement(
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

export async function runtimeRequirement(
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
                : resolve(dirname(settingsPath), configured),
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
