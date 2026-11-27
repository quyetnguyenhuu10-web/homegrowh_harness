import { resolve } from "node:path";
import type { HHError } from "@hh/error-contract";
// Historical option parsing tests only; not a live Session V2 config.
type SandboxRegistryMode = "refresh" | "reconcile";

export type Options = {
    workspace: string;
    settings: string;
    port: number;
    tokenDelayMs: number;
    cases: number;
    durationHours: number;
    toolTimeoutMs: number;
    startupTimeoutMs: number;
    operationTimeoutMs: number;
    resultGraceMs: number;
    recoveryDelayMs: number;
    faultEvery: number;
    contextLimit: number;
    compactThreshold: number;
    colorMode: "auto" | "always" | "never";
    workspaceRegistryMode: SandboxRegistryMode;
    failureLog: string;
    sessions: number;
};

function invalidOption(field: string, value: unknown, message: string): never {
    throw {
        source: "stress_harness", operation: "parse_options", type: "configuration_error",
        message, data: [{ field, value: value ?? null }], causes: [],
    } satisfies HHError;
}

function positiveInteger(value: string, name: string, allowZero = false): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
        invalidOption(name, value, `${name} must be ${allowZero ? "a non-negative" : "a positive"} integer`);
    }
    return parsed;
}

function nonNegativeNumber(value: string, name: string): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) invalidOption(name, value, `${name} must be a non-negative number`);
    return parsed;
}

export function parseOptions(
    args: readonly string[],
    defaults: { workspace: string; settings: string },
): Options {
    const options: Options = {
        ...defaults,
        port: 18080, tokenDelayMs: 0, cases: 0, durationHours: 0,
        toolTimeoutMs: 15000, startupTimeoutMs: 120000, operationTimeoutMs: 25000,
        resultGraceMs: 2000, recoveryDelayMs: 250, faultEvery: 0,
        contextLimit: 200000, compactThreshold: 20000,
        colorMode: "auto", workspaceRegistryMode: "reconcile", failureLog: "", sessions: 1,
    };
    for (const argument of args) {
        const delimiter = argument.indexOf("=");
        const name = delimiter < 0 ? argument : argument.slice(0, delimiter);
        const rawValue = delimiter < 0 ? undefined : argument.slice(delimiter + 1);
        if (!name.startsWith("--") || rawValue === undefined) {
            invalidOption(name, rawValue, `invalid argument: ${argument}`);
        }
        switch (name.slice(2)) {
            case "workspace": options.workspace = resolve(rawValue); break;
            case "settings": options.settings = resolve(rawValue); break;
            case "port": options.port = positiveInteger(rawValue, name, true); break;
            case "token-delay-ms": options.tokenDelayMs = positiveInteger(rawValue, name, true); break;
            case "cases": options.cases = positiveInteger(rawValue, name, true); break;
            case "duration-hours": options.durationHours = nonNegativeNumber(rawValue, name); break;
            case "tool-timeout-ms": options.toolTimeoutMs = positiveInteger(rawValue, name); break;
            case "startup-timeout-ms": options.startupTimeoutMs = positiveInteger(rawValue, name); break;
            case "operation-timeout-ms": options.operationTimeoutMs = positiveInteger(rawValue, name); break;
            case "result-grace-ms": options.resultGraceMs = positiveInteger(rawValue, name); break;
            case "recovery-delay-ms": options.recoveryDelayMs = positiveInteger(rawValue, name, true); break;
            case "fault-every": options.faultEvery = positiveInteger(rawValue, name, true); break;
            case "context-limit": options.contextLimit = positiveInteger(rawValue, name); break;
            case "compact-threshold": options.compactThreshold = positiveInteger(rawValue, name, true); break;
            case "color": {
                if (rawValue !== "auto" && rawValue !== "always" && rawValue !== "never") {
                    invalidOption(name, rawValue, "--color must be auto, always, or never");
                }
                options.colorMode = rawValue;
                break;
            }
            case "workspace-registry-mode": {
                if (rawValue !== "refresh" && rawValue !== "reconcile") {
                    invalidOption(name, rawValue, "--workspace-registry-mode must be refresh or reconcile");
                }
                options.workspaceRegistryMode = rawValue;
                break;
            }
            case "failure-log": options.failureLog = resolve(rawValue); break;
            case "sessions": options.sessions = positiveInteger(rawValue, name); break;
            default: invalidOption(name, rawValue, `unknown argument: ${name}`);
        }
    }
    if (options.failureLog.length === 0) {
        options.failureLog = resolve(options.workspace, ".hh_stress", "failures.jsonl");
    }
    if (options.sessions > 1 && options.cases > 0 && options.cases < options.sessions) {
        invalidOption("--cases", options.cases, "--cases must be 0 or at least --sessions in multi-session mode");
    }
    return options;
}
