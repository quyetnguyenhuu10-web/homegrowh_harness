import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { RuntimeHost } from "../dist/session_api.public.js";

const ok = value => ({ value, error: null });
const ready = (processId, version = 5) => [0, Date.now(), "session_runtime", 2, "ready", [],
    { protocol_version: version, process_id: processId }];

function connection(processId, onClose = () => {}, protocolVersion = 5) {
    let finishRead;
    let first = true;
    return {
        destroyed: false,
        writes: [],
        async receive() {
            if (first) { first = false; return ok(ready(processId, protocolVersion)); }
            return new Promise(resolve => { finishRead = resolve; });
        },
        async send(message) { this.writes.push(message); return ok(undefined); },
        async shutdown() { return ok(undefined); },
        closeTransport() { finishRead?.(ok(null)); onClose(); return ok(undefined); },
        destroyTransport() { this.destroyed = true; finishRead?.(ok(null)); onClose(); return ok(undefined); },
    };
}

test("outdated runtime handshake identifies the actual expected version and executable", async () => {
    const child = Object.assign(new EventEmitter(), {
        pid: 101, exitCode: null, signalCode: null, stderr: new EventEmitter(),
    });
    const peer = connection(101, () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
    }, 3);
    const host = new RuntimeHost({
        listen: async () => ok({ accept: async () => ok(peer), close: async () => ok(undefined) }),
        spawn: () => ok(child),
    });
    const opened = await host.openRuntime({ path: "old-runtime.exe", arguments: ["--", "session_runtime_v2"] });
    assert.equal(opened.value, null);
    assert.equal(opened.error.type, "protocol_error");
    assert.equal(opened.error.message, "Session runtime ready handshake requires protocol version 5");
    assert.deepEqual(opened.error.data[0].expected_protocol_version, 5);
    assert.deepEqual(opened.error.data[0].protocol_version, 3);
    assert.equal(opened.error.data[0].executable, "old-runtime.exe");
    assert.deepEqual(opened.error.data[0].arguments, ["--", "session_runtime_v2"]);
});

test("startup ignores ready from another PID and sends only to the spawned runtime", async () => {
    const decoy = connection(202);
    const runtime = connection(101);
    const candidates = [decoy, runtime];
    const child = Object.assign(new EventEmitter(), {
        pid: 101, exitCode: null, signalCode: null, stderr: new EventEmitter(),
    });
    let listenerClosed = false;
    let accepts = 0;
    const host = new RuntimeHost({
        listen: async () => ok({
            accept: async () => {
                assert.equal(listenerClosed, false);
                accepts++;
                assert.ok(candidates.length, "Host must await the real child after discarding the decoy");
                return ok(candidates.shift());
            },
            close: async () => { listenerClosed = true; return ok(undefined); },
        }),
        spawn: () => ok(child),
    });
    const opened = await host.openRuntime("fixture");
    assert.equal(opened.error, null, JSON.stringify(opened.error));
    try {
        assert.equal(accepts, 2);
        assert.equal(decoy.destroyed, true);
        const received = await host.receiveRuntime(opened.value.runtime_id);
        assert.equal(received.value.data.process_id, child.pid);
        assert.equal((await host.sendRuntime(opened.value.runtime_id, [1, 1, {}])).error, null);
        assert.deepEqual(decoy.writes, []);
        assert.deepEqual(runtime.writes, [[1, 1, {}]]);
    } finally {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
        const closed = await host.closeRuntime(opened.value.runtime_id);
        assert.equal(closed.error, null, JSON.stringify(closed.error));
    }
});

for (const processId of [0, -1, "101", null]) {
    test(`malformed ready process_id ${JSON.stringify(processId)} fails before any command`, async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 101, exitCode: null, signalCode: null, stderr: new EventEmitter(),
        });
        const peer = connection(processId, () => {
            child.exitCode = 0;
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
        });
        let listenerClosed = false;
        const host = new RuntimeHost({
            listen: async () => ok({ accept: async () => ok(peer),
                close: async () => { listenerClosed = true; return ok(undefined); } }),
            spawn: () => ok(child),
        });
        const opened = await host.openRuntime("fixture");
        assert.equal(opened.value, null);
        assert.equal(opened.error.type, "protocol_error");
        assert.deepEqual(opened.error.data, [{ process_id: processId, pid: child.pid }]);
        assert.deepEqual(opened.error.causes, []);
        assert.deepEqual(peer.writes, []);
        assert.equal(listenerClosed, true);
    });
}

test("the original native startup error survives discarding another PID", async () => {
    const original = { source: "ipc", operation: "connect", type: "system_error",
        message: "native failure", data: [{ api: "CreateFileW", code: 2, path: "original pipe" }], causes: [] };
    const child = Object.assign(new EventEmitter(), {
        pid: 101, exitCode: null, signalCode: null, stderr: new EventEmitter(),
    });
    const decoy = connection(202);
    let accepts = 0;
    const host = new RuntimeHost({
        listen: async () => ok({
            accept: async () => {
                if (++accepts === 1) return ok(decoy);
                child.stderr.emit("data", JSON.stringify(original));
                child.exitCode = 1;
                child.emit("exit", 1, null);
                child.emit("close", 1, null);
                return new Promise(() => {});
            },
            close: async () => ok(undefined),
        }),
        spawn: () => ok(child),
    });
    const opened = await host.openRuntime("fixture");
    assert.equal(opened.value, null);
    assert.equal(opened.error.operation, "open_runtime");
    assert.deepEqual(opened.error.causes, [original]);
    assert.equal(decoy.destroyed, true);
});
