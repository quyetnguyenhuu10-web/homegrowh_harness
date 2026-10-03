import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type HHError } from "@hh/plugin-loader";

import { runWithStreams } from "./lifecycle.ts";

function nativeFailure(operation: string): HHError {
    return {
        source: "sandbox", operation, type: "system_error",
        message: "Access is denied.",
        data: [{ api: operation, code: 5, category: "system", path: "C:\\Users" }],
        causes: [],
    };
}

test("early stream rejections are observed and the original tool error survives", async () => {
    const original = nativeFailure("SetFileSecurityW");
    let closed = false;
    const result = await runWithStreams(
        [Promise.reject(original), Promise.reject(original)],
        async () => { await nextTurn(); throw original; },
        async () => { closed = true; return { code: 0, signal: null }; },
    );
    assert.equal(closed, true);
    assert.equal(result.value, null);
    assert.equal(result.error, original);
});

test("cleanup and stream failures retain independent causes", async () => {
    const tool = nativeFailure("SetFileSecurityW");
    const close = nativeFailure("close_runtime");
    const stream = nativeFailure("stream_error");
    const result = await runWithStreams(
        [Promise.reject(stream)],
        async () => { throw tool; },
        async () => { throw close; },
    );
    assert.equal(result.value, null);
    assert.deepEqual(result.error?.causes, [tool, close, stream]);
});

test("runtime closes before waiting for stream EOF", async () => {
    let eof!: () => void;
    const stream = new Promise<void>((resolve) => { eof = resolve; });
    const exit = { code: 0, signal: null };
    const result = await runWithStreams([stream], async () => {}, async () => {
        eof();
        return exit;
    });
    assert.equal(result.value, exit);
    assert.equal(result.error, null);
});

test("CLI reports a structured startup error with a failing exit status", () => {
    const cli = new URL("../session_runtime_cli.ts", import.meta.url);
    const child = spawnSync(process.execPath, [fileURLToPath(cli)], {
        encoding: "utf8", timeout: 10000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.doesNotMatch(child.stderr, /UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION/);
    const error = JSON.parse(child.stderr.slice(child.stderr.indexOf("\n") + 1));
    assert.deepEqual(Object.keys(error).sort(), ["causes", "data", "message", "operation", "source", "type"]);
    assert.equal(error.source, "session_runtime_cli");
    assert.match(error.data[0].usage, /session_runtime_cli\.ts/);
});

test("CLI preserves a tool failure when its event stream rejects first", () => {
    const original = nativeFailure("SetFileSecurityW");
    const cliUrl = new URL("../session_runtime_cli.ts", import.meta.url).href;
    // Run the actual CLI in a child, with a plugin stub and in-memory config.
    // No credentials are stored and no provider or native runtime is started.
    const fixture = `
        import assert from "node:assert/strict";
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        import { PluginRegistry } from "@hh/plugin-loader";
        const original = ${JSON.stringify(original)};
        const config = {
            runtime_config_path: "fixture-runtime.toml",
            sessions: [{
            provider: "fixture", model_id: "fixture", history: [],
            session_current: {}, tool_definitions: [],
            compaction_prompt_path: "fixture-prompt", workspace_path: ".",
            sandbox_config: { read_only: [], read_write: [], network: "none" },
            }], workspaces: [],
        };
        fs.readFile = async path => String(path).endsWith("session.json")
            ? JSON.stringify(config) : path === "fixture-settings"
            ? '[[model]]\\nmodel_id = "fixture"\\nendpoint = "http://fixture.test"\\n' : "";
        syncBuiltinESMExports();
        let eof;
        const closed = new Promise(resolve => { eof = resolve; });
        const success = value => ({ value: { value, error: null }, error: null });
        const failure = () => ({ value: { value: null, error: original }, error: null });
        PluginRegistry.prototype.load = async () => ({ error: null, value: {
            async call(name, ...args) {
                if (name === "get_error") return { value: [original], error: null };
                if (name === "set_credential" || name === "open_runtime") {
                    assert.equal(String(args[0]).endsWith("fixture-runtime.toml"), true);
                    return success(name === "set_credential" ? true : { runtime_id: 1 });
                }
                if (name === "register_session") {
                    assert.equal(String(args[2].sessions[0].settings_path).endsWith("fixture-runtime.toml"), true);
                    assert.equal(args[2].sessions[0].endpoint, "http://fixture.test");
                    assert.deepEqual(args[2].sessions[0].sandbox_config, { read_only: [], read_write: [], network: "none" });
                    assert.deepEqual(args[2].workspaces, []);
                    return success({ command_id: 1, state: "registering", result: { sessions: [{ session_id: 0, state: "registering" }] } });
                }
                if (name === "stream_event") return failure();
                if (name === "stream_error") { await closed; return success(null); }
                if (name === "approve_tool") return failure();
                if (name === "start_request") return success({ command_id: 1, state: "streaming", result: { turn_id: 1 } });
                if (name === "request_status") return success({ command_id: 1, state: "streaming", result: {
                    turn_id: 1, model_finished: true, tools_seen: 1, tools_completed: 0,
                    next_tool: { tool_index: 0, ready: true, tool_call: {} },
                } });
                if (name === "close_runtime") { eof(); return success({ code: 0, signal: null }); }
                if (name === "close") return success({ command_id: 1, state: "closed", result: { sessions: [] } });
                return success({ command_id: 1, state: "request", result: {} });
            },
        }});
        process.argv = [process.execPath, ${JSON.stringify(cliUrl)},
            "fixture-settings", "fixture-signature", "fixture-key"];
        process.env.HH_TEST_AUTO_APPROVE_TOOLS = "1";
        await import(${JSON.stringify(cliUrl)});
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", fixture], {
        encoding: "utf8", timeout: 10000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.doesNotMatch(child.stderr, /UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION/);
    const error = JSON.parse(child.stderr.slice(child.stderr.indexOf("\n") + 1));
    assert.deepEqual(error, original);
});
