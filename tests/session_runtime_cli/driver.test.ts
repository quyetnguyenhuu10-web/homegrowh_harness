import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RuntimeActivity } from "./activity.ts";
import type { HHError } from "@hh/plugin-loader";
import { ToolApprovalGate } from "./approval.ts";
import { driveRuntime, driveSession, type RequestStatus, type SessionCommand } from "./driver.ts";
import type { SessionRuntimeConfig } from "../../plugins/session-api/src/commands.ts";
import { RuntimeReadiness } from "./readiness.ts";

function fixture(onStatus?: (status: RequestStatus, activity: RuntimeActivity) => void) {
    const activity = new RuntimeActivity();
    const signals = new EventEmitter();
    const calls: { name: string; args: unknown[] }[] = [];
    let turn = 0;
    let status: RequestStatus = { turn_id: 1, model_finished: false, tools_seen: 2, tools_completed: 0,
        next_tool: { tool_index: 0, ready: false, tool_call: {} } };
    const command: SessionCommand = async (name, ...args) => {
        calls.push({ name, args });
        let state: "request" | "streaming" | "finished" | "closed" = "streaming";
        let result: unknown = null;
        if (name === "register_session") state = "request";
        if (name === "start_request" && ++turn > 1) {
            status = { turn_id: turn, model_finished: true, tools_seen: 0, tools_completed: 0, next_tool: null };
        }
        if (name === "request_status") {
            result = structuredClone(status);
            onStatus?.(status, activity);
            signals.emit("status");
        }
        if (name === "approve_tool") {
            assert.equal(args[0], status.turn_id);
            assert.equal(args[1], status.next_tool?.tool_index);
            ++status.tools_completed;
            status.next_tool = status.tools_completed < status.tools_seen
                ? { tool_index: status.tools_completed, ready: true, tool_call: {} } : null;
        }
        if (name === "complete_request") state = turn > 1 ? "finished" : "request";
        if (name === "close") state = "closed";
        return { command_id: calls.length, state, result };
    };
    return { activity, signals, calls, command, status };
}

test("IPC caller stays idle and sends one permit per explicit approval", { timeout: 3000 }, async () => {
    const f = fixture();
    const input = new PassThrough();
    const gate = new ToolApprovalGate(input, false, () => {}, () => f.activity.notify());
    const firstRead = once(f.signals, "status");
    const running = driveSession(f.command, "request", f.activity, gate);
    running.catch(() => {});
    try {
        await firstRead;
        await nextTurn();
        f.activity.event({ source: "session_runtime", type: "command_finished" });
        await nextTurn();
        assert.equal(f.calls.filter(c => c.name === "request_status").length, 1);
        assert.equal(f.calls.filter(c => c.name === "approve_tool").length, 0);

        const readyRead = once(f.signals, "status");
        f.status.next_tool!.ready = true;
        f.activity.event({ source: "sessions", type: "tool_ready" });
        await readyRead;
        await nextTurn();
        assert.equal(f.calls.filter(c => c.name === "approve_tool").length, 0);
        input.write("approve\napprove\n");
        await nextTurn();
        assert.deepEqual(f.calls.filter(c => c.name === "approve_tool").map(c => c.args), [[1, 0]]);
        input.write("approve\n");
        await nextTurn();
        assert.deepEqual(f.calls.filter(c => c.name === "approve_tool").map(c => c.args), [[1, 0], [1, 1]]);
        assert.equal(f.calls.some(c => c.name === "complete_request"), false);
        f.status.model_finished = true;
        f.activity.event({ source: "sessions", type: "request_finished" });
        await running;
        assert.equal(f.calls.at(-1)?.name, "complete_request");
        assert.equal(f.calls.some(c => c.name === "close"), false);
    } finally { gate.close(); input.destroy(); }
});

test("tool readiness during the status command wakes the next inspection", { timeout: 3000 }, async () => {
    let first = true;
    const f = fixture((status, activity) => {
        if (!first) return;
        first = false;
        status.next_tool!.ready = true;
        status.model_finished = true;
        activity.event({ source: "sessions", type: "tool_ready" });
    });
    await driveSession(f.command, "request", f.activity, { ready: () => true });
    assert.deepEqual(f.calls.filter(c => c.name === "approve_tool").map(c => c.args), [[1, 0], [1, 1]]);
    assert.equal(f.calls.filter(c => c.name === "request_status").length, 5);
});

test("closing approval input wakes a caller waiting for permission", { timeout: 3000 }, async () => {
    const f = fixture();
    f.status.next_tool!.ready = true;
    const input = new PassThrough();
    const gate = new ToolApprovalGate(input, false, () => {}, () => f.activity.notify());
    const inspected = once(f.signals, "status");
    const running = driveSession(f.command, "request", f.activity, gate);
    const rejected = assert.rejects(running, error => (error as HHError).operation === "approve_tool"
        && (error as HHError).type === "state_error");
    try {
        await inspected;
        await nextTurn();
        input.end();
        await rejected;
        assert.equal(f.calls.some(c => c.name === "approve_tool"), false);
    } finally { gate.close(); input.destroy(); }
});

for (const closed of [false, true]) {
    test(closed ? "IPC EOF wakes the idle driver" : "IPC stream failure wakes the idle driver with the original error",
        { timeout: 3000 }, async () => {
        const f = fixture();
        const inspected = once(f.signals, "status");
        const original = { source: "ipc_client", operation: "receive", type: "system_error",
            message: "original receive error", data: [{ code: "EPIPE" }], causes: [] };
        const running = driveSession(f.command, "request", f.activity, { ready: () => true });
        const rejected = assert.rejects(running, error => closed ? (error as HHError).type === "state_error" : error === original);
        await inspected;
        if (closed) f.activity.close(); else f.activity.fail(original);
        await rejected;
        assert.equal(f.calls.filter(c => c.name === "request_status").length, 1);
    });
}

test("batch driver registers once, targets zero-based sessions and closes the whole batch once", async () => {
    const config = { sessions: [{}, {}], workspaces: [] } as unknown as SessionRuntimeConfig;
    const calls: { name: string; args: unknown[] }[] = [];
    const command: SessionCommand = async (name, ...args) => {
        calls.push({ name, args });
        return { command_id: calls.length, state: name === "register_session" ? "registering" : "closed",
            result: name === "register_session" ? { sessions: [{ session_id: 0, state: "registering" },
                { session_id: 1n, state: "registering" }] } : { sessions: [] } };
    };
    const selected: (number | bigint)[] = [];
    await driveRuntime(command, config, async (sessionId, state, command) => {
        assert.equal(state, "request");
        selected.push(sessionId);
        await command("declare_request");
        await command("approve_tool", 7n, 2n);
    }, async () => ({ session_id: selected.length === 0 ? 0 : 1n, state: "request", error: null }));
    assert.deepEqual(selected, [0, 1n]);
    assert.deepEqual(calls, [
        { name: "register_session", args: [config] },
        { name: "declare_request", args: [0] },
        { name: "approve_tool", args: [0, 7n, 2n] },
        { name: "declare_request", args: [1n] },
        { name: "approve_tool", args: [1n, 7n, 2n] },
        { name: "close", args: [] },
    ]);
});

test("batch driver rejects response indices that cannot identify the configured sessions", async () => {
    const config = { sessions: [{}], workspaces: [] } as unknown as SessionRuntimeConfig;
    let ran = false;
    const response = { command_id: 1, state: "registering" as const, result: { sessions: [{ session_id: 1, state: "registering" }] } };
    await assert.rejects(driveRuntime(async () => response, config, async () => { ran = true; },
        async () => ({ session_id: 0, state: "request", error: null })),
        error => (error as HHError).operation === "register_session" && (error as HHError).type === "protocol_error");
    assert.equal(ran, false);
});

test("a ready session runs before an earlier pending workspace and survives that workspace failure", async () => {
    const config = { sessions: [{}, {}], workspaces: [] } as unknown as SessionRuntimeConfig;
    const readiness = new RuntimeReadiness(2);
    const original: HHError = { source: "sandbox", operation: "registry", type: "system_error",
        message: "Original workspace failure", data: [{ code: 5, path: "first-workspace" }], causes: [] };
    const calls: string[] = [];
    const command: SessionCommand = async name => {
        calls.push(name);
        return { command_id: calls.length, state: name === "register_session" ? "registering" : "closed",
            result: { sessions: name === "register_session" ? [{ session_id: 0, state: "registering" },
                { session_id: 1, state: "registering" }] : [] } };
    };
    let began!: () => void;
    const firstStarted = new Promise<void>(resolve => { began = resolve; });
    const ran: (number | bigint)[] = [];
    const running = driveRuntime(command, config, async sessionId => { ran.push(sessionId); began(); }, () => readiness.next());
    const rejected = assert.rejects(running, error => error === original);
    readiness.event({ source: "session_runtime", type: "session_ready", data: { session_id: 1, state: "request" } });
    await firstStarted;
    assert.deepEqual(ran, [1]);
    assert.deepEqual(calls, ["register_session"]);
    readiness.event({ source: "session_runtime", type: "session_registration_failed", data: { session_id: 0, error: original } });
    await rejected;
    assert.deepEqual(calls, ["register_session", "close"]);
});
