import { RuntimeHost } from "./runtime/host.public.js";
export type { CommandResult } from "./runtime/host.events.support_public.js";
export type { RuntimeCloseResult } from "./runtime/process.js";
import type { UInt64 } from "./commands.js";
import { failure, makeError, success } from "./error.shared_leaf.js";
import { runtimeExecutableRequirement } from "./settings.js";
import { resolve } from "node:path";
import { parseEvent } from "./events.js";

const host = new RuntimeHost();

// SESSION_V2_TERMINAL_NOTE(2026-10-12): This library's host lifecycle is
// longer than any one model Send. Keep the native process/PTY owner resident
// under an explicit (runtime config, trusted conversation ID) key.
// Closing a native Session does NOT release its sandbox terminals.
// Releasing a lease makes this same runtime available for the next Send.
// Actual process shutdown remains explicit through close_runtime, or happens
// when the host tears down the plugin and closes the IPC transport.
type Resident = {
    runtime_id: bigint;
    settings_path: string;
    owner_id: string;
    busy: boolean;
    session_open: boolean;
    workspace_path: string | null;
    next_command_id: bigint;
};
const residents = new Map<string, Resident>();
const residentIds = new Map<bigint, string>();
const openings = new Set<string>();

function ownerKey(settingsPath: string, ownerId: string): string {
    return JSON.stringify([settingsPath, ownerId]);
}

export async function openPersistentRuntime(settingsPath: string, ownerId: string) {
    if (typeof settingsPath !== "string" || !settingsPath || settingsPath.includes("\0")
        || typeof ownerId !== "string" || !ownerId || ownerId.length > 160
        || ownerId.split("").some(character => character.charCodeAt(0) < 32))
        return failure(makeError("open_persistent_runtime", "validation_error",
            "A runtime configuration path and a trusted conversation owner ID are required"));
    settingsPath = resolve(settingsPath);
    const key = ownerKey(settingsPath, ownerId);
    const previous = residents.get(key);
    if (previous) {
        if (previous.busy) return failure(makeError("open_persistent_runtime", "state_error",
            "The conversation already has an active Session lease"));
        const healthy = host.checkRuntimeHealth(previous.runtime_id);
        if (healthy.error !== null) return failure(healthy.error);
        previous.busy = true;
        return success({ runtime_id: previous.runtime_id, next_command_id: previous.next_command_id });
    }
    if (openings.has(key)) return failure(makeError("open_persistent_runtime", "state_error",
        "The conversation runtime is currently starting"));
    openings.add(key);
    try {
        const opened = await openRuntime(settingsPath);
        if (opened.error !== null) return opened;
        const resident: Resident = {
            runtime_id: opened.value.runtime_id, settings_path: settingsPath,
            owner_id: ownerId, busy: true, workspace_path: null,
            next_command_id: 1n, session_open: false,
        };
        residents.set(key, resident);
        residentIds.set(resident.runtime_id, key);
        return success({ runtime_id: resident.runtime_id, next_command_id: resident.next_command_id });
    } finally {
        openings.delete(key);
    }
}

export function recordPersistentCommandId(runtimeId: UInt64, commandId: UInt64) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (key === undefined) return;
    const resident = residents.get(key)!;
    const next = (typeof commandId === "bigint" ? commandId : BigInt(commandId)) + 1n;
    if (next > resident.next_command_id) resident.next_command_id = next;
}

export function recordPersistentSessionState(runtimeId: UInt64, open: boolean,
    workspacePath?: string) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (key === undefined) return;
    const resident = residents.get(key)!;
    resident.session_open = open;
    if (open && workspacePath !== undefined) resident.workspace_path = workspacePath;
}

export function validatePersistentRegistration(runtimeId: UInt64, ownerId: string | undefined,
    workspacePath: string | undefined, settingsPath: string | undefined) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (!key) return success(null);
    const entry = residents.get(key)!;
    if (!entry.busy || ownerId !== entry.owner_id
        || workspacePath === undefined || workspacePath.length === 0
        || settingsPath !== entry.settings_path
        || (entry.workspace_path !== null && entry.workspace_path !== workspacePath))
        return failure(makeError("register_session", "permission_denied",
            "Persistent Terminal owner, workspace and runtime policy must match the leased conversation"));
    // Native registry checks canonical workspace and the complete runtime
    // account/PSEC policy again; pin this plugin-side path only AFTER
    // register_session has succeeded.
    return success(null);
}

export function releasePersistentRuntime(runtimeId: UInt64) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (!key) return failure(makeError("release_persistent_runtime", "state_error",
        "Runtime is not a persistent conversation lease"));
    const resident = residents.get(key)!;
    if (!resident.busy) return failure(makeError("release_persistent_runtime", "state_error",
        "Conversation runtime lease has already been released"));
    if (resident.session_open) return failure(makeError("release_persistent_runtime", "state_error",
        "Close or cancel the registered Session before releasing its runtime lease"));
    resident.busy = false;
    return success({ released: true, runtime_id: id });
}

export async function openRuntime(settingsPath: string) {
    const executable = await runtimeExecutableRequirement(
        settingsPath,
        "session_runtime_executable",
        "session_runtime_v2",
    );
    return executable.error === null
        ? host.openRuntime(executable.value)
        : failure(executable.error);
}
export function sendRuntime(runtimeId: UInt64, message: unknown) { return host.sendRuntime(runtimeId, message); }
export async function streamRuntimeEvent(runtimeId: UInt64) {
    const value = await host.streamRuntimeEvent(runtimeId);
    if (value.error === null && value.value !== null) {
        const parsed = parseEvent(value.value);
        if (parsed.error === null && parsed.value.source === "sessions_v2"
            && parsed.value.type === "cancel_finished")
            recordPersistentSessionState(runtimeId, false);
    }
    return value;
}
export async function receiveRuntime(runtimeId: UInt64) {
    const streamed = await streamRuntimeEvent(runtimeId);
    if (streamed.error !== null) return failure(streamed.error);
    return streamed.value === null ? success(null) : parseEvent(streamed.value);
}
export async function streamRuntimeEventJson(runtimeId: UInt64) {
    const streamed = await streamRuntimeEvent(runtimeId);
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
export async function closeRuntime(runtimeId: UInt64) {
    // The runtime is still owned by the conversation until native shutdown and
    // transport cleanup finish. Forgetting the lease first loses the only
    // address through which the caller could retry a failed close.
    const closed = await host.closeRuntime(runtimeId);
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    if (closed.error === null || !host.hasRuntime(id)) {
        const key = residentIds.get(id);
        if (key !== undefined) {
            residentIds.delete(id);
            residents.delete(key);
        }
    }
    return closed;
}
