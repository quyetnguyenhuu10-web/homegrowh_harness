import { RuntimeHost } from "./runtime/host.js";
export type { CommandResult } from "./runtime/entry.js";
export type { RuntimeCloseResult } from "./runtime/process.js";
import type { UInt64 } from "./commands.js";
import { failure, success } from "./error.js";
import { runtimeRequirement } from "./settings.js";

const host = new RuntimeHost();

export async function openRuntime(settingsPath: string) {
    const executable = await runtimeRequirement(
        settingsPath,
        "session_runtime_executable",
    );
    return executable.error === null
        ? host.openRuntime(executable.value)
        : failure(executable.error);
}
export function sendRuntime(runtimeId: UInt64, message: unknown) { return host.sendRuntime(runtimeId, message); }
export function receiveRuntime(runtimeId: UInt64) { return host.receiveRuntime(runtimeId); }
export function streamRuntimeEvent(runtimeId: UInt64) { return host.streamRuntimeEvent(runtimeId); }
export async function streamRuntimeEventJson(runtimeId: UInt64) {
    const streamed = await host.streamRuntimeEvent(runtimeId);
    if (streamed.error !== null) return failure(streamed.error);
    if (streamed.value === null) return success(null);
    return success(JSON.stringify(streamed.value, (_key, value) =>
        typeof value === "bigint"
            ? { $hh_type: "bigint", value: value.toString() }
            : value));
}
export function streamRuntimeError(runtimeId: UInt64) { return host.streamRuntimeError(runtimeId); }
export function executeRuntimeCommand(runtimeId: UInt64, commandId: UInt64, message: unknown) {
    return host.executeRuntimeCommand(runtimeId, commandId, message);
}
export function closeRuntime(runtimeId: UInt64) { return host.closeRuntime(runtimeId); }
