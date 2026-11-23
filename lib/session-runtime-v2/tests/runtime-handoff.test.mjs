import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { HubServer } from "../dist/runtime/hub-transport.js";
import { buildSessionConfig, getActiveModel } from "../dist/session_api.public.js";
import { registerSession, closeSession } from "../dist/commands.js";
import { openRuntime, receiveRuntime, executeRuntimeCommand, closeRuntime } from "../dist/session_api.public.js";
import { RuntimeHost } from "../dist/session_api.public.js";
import { runtimeExecutableRequirement } from "../dist/settings.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const runtimePath = join(root, "configs", "runtimev2.toml");

test("real Host-to-Session-V2 registration handoff without a provider request",
    { skip: process.env.HH_TEST_RUNTIME_HANDOFF !== "1", timeout: 90000 }, async () => {
    const workspace = await mkdtemp(join(tmpdir(), "hh-register-handoff-"));
    let runtimeId = null;
    let primaryError = null;
    const trace = process.env.HH_HANDOFF_TRACE === "1";
    let spawnedPid = null;
    const host = trace ? new RuntimeHost({
        listen: (name, path, args) => HubServer.open(name, path, args),
        spawn(path, pipeName, args = []) {
            const child = spawn(path, [...args, pipeName], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
            spawnedPid = child.pid;
            console.log("handoff=native_spawn", { pid: child.pid, parent: process.pid });
            child.once("exit", (code, signal) => console.log("handoff=native_exit", { code, signal, pid: child.pid }));
            child.stderr.on("data", chunk => console.log("handoff=native_stderr", String(chunk).slice(0, 3000)));
            return { value: child, error: null };
        },
    }) : null;
    const api = host === null
        ? { open: openRuntime, ready: receiveRuntime, execute: executeRuntimeCommand, close: closeRuntime }
        : { open: async settings => {
            const requirement = await runtimeExecutableRequirement(settings, "session_runtime_executable", "session_runtime_v2");
            return requirement.error === null ? host.openRuntime(requirement.value) : requirement;
        }, ready: id => host.receiveRuntime(id), execute: (id, commandId, command) => host.executeRuntimeCommand(id, commandId, command), close: id => host.closeRuntime(id) };
    try {
        console.log("handoff=build_config");
        const active = await getActiveModel(runtimePath);
        assert.equal(active.error, null, JSON.stringify(active.error));
        const built = await buildSessionConfig({
            workspace_path: workspace, runtime_config_path: runtimePath,
            model_id: active.value.model_id, history: [],
            session_current: { messages: [{ role: "user", content: "synthetic handoff only" }] },
            terminal_owner_id: "handoff" + process.pid,
        });
        assert.equal(built.error, null, JSON.stringify(built.error));
        console.log("handoff=open_runtime");
        let executableSettings = runtimePath;
        if (process.env.HH_HANDOFF_EXECUTABLE) {
            executableSettings = join(workspace, "runtime-process.toml");
            await writeFile(executableSettings, `[runtime]\nsession_runtime_executable={path=${JSON.stringify(process.env.HH_HANDOFF_EXECUTABLE.replaceAll("\\", "/"))},arguments=[]}\n`);
        }
        const opened = await api.open(executableSettings);
        assert.equal(opened.error, null, JSON.stringify(opened.error));
        runtimeId = opened.value.runtime_id;
        const ready = await api.ready(runtimeId);
        assert.equal(ready.error, null, JSON.stringify(ready.error));
        assert.equal(ready.value.kind, "ready");
        if (spawnedPid !== null) assert.equal(ready.value.data.process_id, spawnedPid);
        console.log("handoff=ready", { peer_pid: ready.value.data?.process_id ?? null, expected_pid: spawnedPid,
            event: ready.value });
        // buildSessionConfig also supplies Workspace-owned dispatcher metadata;
        // native Session receives only the five supported config groups.
        const { tools: _dispatcherTools, ...nativeConfig } = built.value;
        const command = registerSession(1n, nativeConfig);
        assert.equal(command.error, null, JSON.stringify(command.error));
        console.log("handoff=register_session");
        const registered = await api.execute(runtimeId, 1n, command.value);
        console.log("handoff=register_response", registered.error === null ? "ok" : JSON.stringify({
            source: registered.error.source, operation: registered.error.operation,
            type: registered.error.type, message: registered.error.message,
            causes: registered.error.causes?.map(e => ({ source: e.source, operation: e.operation, type: e.type, message: e.message })),
        }));
        assert.equal(registered.error, null, JSON.stringify(registered.error));
        assert.equal(registered.value.state, "request");
        console.log("handoff=register_ack");
        const close = closeSession(2n);
        assert.equal(close.error, null, JSON.stringify(close.error));
        const closed = await api.execute(runtimeId, 2n, close.value);
        assert.equal(closed.error, null, JSON.stringify(closed.error));
        console.log("handoff=close_ack");
    } catch (error) {
        primaryError = error;
        throw error;
    } finally {
        if (runtimeId !== null) {
            const stopped = await api.close(runtimeId);
            if (stopped.error !== null) console.log("handoff=cleanup_failure", JSON.stringify({
                source: stopped.error.source, operation: stopped.error.operation,
                type: stopped.error.type, message: stopped.error.message,
            }));
            if (primaryError === null) assert.equal(stopped.error, null, JSON.stringify(stopped.error));
        }
        await rm(workspace, { recursive: true, force: true });
    }
    });
