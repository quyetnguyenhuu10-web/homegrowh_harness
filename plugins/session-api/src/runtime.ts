import { RuntimeHost } from "./runtime/host.js";
export type { CommandResult } from "./runtime/entry.js";
export type { RuntimeCloseResult } from "./runtime/process.js";
import type { UInt64 } from "./commands.js";
import { failure } from "./error.js";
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
export function receiveRuntime(runtimeId: UInt64, sessionId: UInt64) { return host.receiveRuntime(runtimeId, sessionId); }
export function streamRuntimeEvent(runtimeId: UInt64, sessionId: UInt64) { return host.streamRuntimeEvent(runtimeId, sessionId); }
export function streamRuntimeError(runtimeId: UInt64, sessionId: UInt64) { return host.streamRuntimeError(runtimeId, sessionId); }
export function executeRuntimeCommand(runtimeId: UInt64, commandId: UInt64, message: unknown) {
    return host.executeRuntimeCommand(runtimeId, commandId, message);
}
export function closeRuntime(runtimeId: UInt64) { return host.closeRuntime(runtimeId); }
