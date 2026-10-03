import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import { parse } from "smol-toml";

import {
    failure,
    makeError,
    normalizeError,
    success,
    type Result,
} from "./error.js";

type RuntimeTable = Record<string, unknown>;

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

        const mode = (block as RuntimeTable).registry_mode;
        if (mode !== "refresh" && mode !== "reconcile") {
            return failure(makeError(
                "load_runtime_requirements",
                "configuration_error",
                "runtime.registry_mode must be refresh or reconcile",
                [{ path: settingsPath, field: "runtime.registry_mode", value: mode ?? null }],
            ));
        }

        const entry = (block as RuntimeTable)[field];
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            return failure(makeError(
                "load_runtime_requirements",
                "configuration_error",
                `runtime.${field} is required`,
                [{ path: settingsPath, field: `runtime.${field}` }],
            ));
        }

        const configured = (entry as RuntimeTable).path;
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
