import { connect } from "@hh/ipc-client";
import { failure, normalizeError, success } from "../../dist/error.js";

const providerError = {
    source: "provider", operation: "request", type: "http_error",
    message: "Original HTTP 429 failure", data: [{
        status_code: 429, status_line: "HTTP/1.1 429 Too Many Requests",
        body: { original: ["provider", null, true] }, stack: "original provider stack", path: "provider-path",
    }], causes: [],
};
const primary = {
    source: "sessions", operation: "approve_tool", type: "dependency_error",
    message: "Provider request failed", data: [null, true, 12, "text", [1, { arbitrary: "JSON" }]],
    causes: [providerError],
};
const secondary = {
    source: "sandbox", operation: "release", type: "system_error",
    message: "Original cleanup failure", data: [{ code: 5, category: "system", api: "fixture.cleanup", path: "cleanup-path" }],
    causes: [],
};

async function run() {
    const connected = await connect(process.argv[2]);
    if (connected.error !== null) return failure(connected.error);
    const connection = connected.value;
    let sequence = 1n;
    const publish = (source, level, type, data) => connection.send([
        sequence++, BigInt(Date.now()), source, level, type, [["runtime", "fixture"],
            ...(data.session_id === undefined ? [] : [["session_id", String(data.session_id)]])], data,
    ]);
    let outcome = await publish("session_runtime", 2, "ready", { protocol_version: Number(process.argv[3] ?? 4) });
    if (outcome.error !== null) {
        connection.destroyTransport();
        return outcome;
    }
    try {
        for await (const received of connection.messages()) {
            if (received.error !== null) {
                outcome = received;
                break;
            }
            const [commandId, kind, payload] = received.value;
            const selector = payload?.session_id === undefined ? {} : { session_id: payload.session_id };
            if (kind === 11) {
                outcome = await publish("session_runtime", 4, "command_failed", { command_id: commandId, ...selector, error: primary });
                if (outcome.error !== null) break;
                outcome = await publish("sessions", 4, "secondary_error", { ...selector, error: secondary });
            } else {
                const result = kind === 1 ? { sessions: payload.sessions.map((_, session_id) => ({ session_id, state: "registering" })) }
                    : kind === 9 ? { turn_id: 2 } : kind === 10 ? {
                    turn_id: 2, model_finished: false, tools_seen: 1, tools_completed: 0,
                    next_tool: { tool_index: 0, tool_call: {}, ready: true },
                    context_usage: 10, context_limit: 100, checkpoint_exact: false,
                } : kind === 8 ? { sessions: [] } : { kind };
                outcome = await publish("session_runtime", 2, "command_finished", {
                    command_id: commandId, ...selector, state: kind === 1 ? "registering"
                        : kind === 8 ? "closed" : kind === 9 || kind === 10 ? "streaming" : "request", result,
                });
                if (outcome.error === null && kind === 1) {
                    for (const [session_id, session] of payload.sessions.entries()) {
                        outcome = await publish("session_runtime", 2, "session_ready", {
                            session_id, state: "request", workspace_path: session.workspace_path,
                        });
                        if (outcome.error !== null) break;
                    }
                }
            }
            if (outcome.error !== null) break;
        }
    } catch (error) {
        outcome = failure(normalizeError(error, "fixture_runtime", "protocol_error"));
    }
    const cleanup = connection.destroyTransport();
    if (cleanup.error !== null) return cleanup;
    return outcome.error === null ? success(undefined) : outcome;
}

const outcome = await run();
if (outcome.error !== null) {
    console.error(outcome.error);
    process.exitCode = 1;
}
