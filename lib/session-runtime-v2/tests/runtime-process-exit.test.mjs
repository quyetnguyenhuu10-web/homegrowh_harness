import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { RuntimeProcess } from "../dist/runtime/process.js";
import { RuntimeHost } from "../dist/runtime/host.public.js";
import { HubServer } from "../dist/runtime/hub-transport.js";

test("unexpected exit 5 preserves plain stderr and native process identity", async () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 41731;
    child.spawnfile = "C:\\fixture\\session-runtime.exe";
    child.exitCode = null;
    child.signalCode = null;
    const monitor = new RuntimeProcess(child);
    monitor.connected();
    child.stderr.emit("data", Buffer.from("native runtime failed before emitting JSON\n"));
    child.emit("exit", 5, null);
    child.emit("close", 5, null);
    const failed = await monitor.waitForExit();
    assert.equal(failed.value, null);
    assert.equal(failed.error.operation, "runtime_process");
    assert.equal(failed.error.data[0].exit_code, 5);
    assert.equal(failed.error.data[0].pid, 41731);
    assert.equal(failed.error.data[0].executable, child.spawnfile);
    assert.match(failed.error.data[0].stderr, /native runtime failed/);
});

test("a crashed native Session skips shutdown to its closed Hub and releases the runtime owner", {
    timeout: 20000,
}, async () => {
    const harness = resolve(fileURLToPath(new URL("../../../executable/homegrowth_harness.exe", import.meta.url)));
    let child;
    const host = new RuntimeHost({
        listen: (name, path, args) => HubServer.open(name, path, args),
        spawn(path, pipeName, args = []) {
            child = spawn(path, [...args, pipeName], {
                stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
            });
            return { value: child, error: null };
        },
    });
    const opened = await host.openRuntime({ path: harness, arguments: ["--", "session_runtime_v2"] });
    assert.equal(opened.error, null, JSON.stringify(opened.error));
    const id = opened.value.runtime_id;
    try {
        const ready = await host.receiveRuntime(id);
        assert.equal(ready.error, null, JSON.stringify(ready.error));
        assert.equal(ready.value.kind, "ready");
        const exited = new Promise(finish => child.once("close", finish));
        assert.equal(child.kill(), true);
        await exited;
        const closed = await host.closeRuntime(id);
        assert.notEqual(closed.error, null, "An unexpected native exit must remain an error");
        assert.match(JSON.stringify(closed.error), /Session runtime exited unsuccessfully/);
        assert.doesNotMatch(JSON.stringify(closed.error), /Message Hub client is closed/);
        assert.equal(host.hasRuntime(id), false, "Completed cleanup must retire the failed runtime");
    } finally {
        if (child?.exitCode === null && child?.signalCode === null) child?.kill();
        if (host.hasRuntime(id)) await host.closeRuntime(id);
    }
});
