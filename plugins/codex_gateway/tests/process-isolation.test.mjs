import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

test("Codex extension keeps its backend in a separate pid and queues stateful UI actions", () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-codex-isolation-"));
  try {
    // Node preloads this probe only in the forked plugin process. No test-only
    // API or production diagnostics are added to the extension protocol.
    const marker = join(directory, "worker-pids.txt");
    const preload = join(directory, "probe.cjs");
    writeFileSync(preload, `
      if (typeof process.send === "function") {
        require("node:fs").appendFileSync(
          process.env.CODEX_GATEWAY_TEST_PID_FILE, String(process.pid) + "\\n");
      }
    `);
    const entry = pathToFileURL(fileURLToPath(new URL("../../../package/plugin/runtime/process_buffer.mjs", import.meta.url))).href;
    const worker = pathToFileURL(fileURLToPath(new URL("../../../package/plugin/runtime/managed_worker.mjs", import.meta.url))).href;
    const manifest = fileURLToPath(new URL("../plugin.json", import.meta.url));
    const script = `
      import { createProcessBuffer } from ${JSON.stringify(entry)};
      const transport = createProcessBuffer(new URL(${JSON.stringify(worker)}),
        { args: [${JSON.stringify(manifest)}, "serial"] });
      const invoke = async (api, input) => {
        const response = await transport.invoke({api, input});
        if (response.error !== null) throw new Error(response.error.message);
        return response.value;
      };
      try {
        const [models, description] = await Promise.all([
          invoke(13, {}),
          invoke(14, {}),
        ]);
        const instanceId = "codex-process-queue";
        const [opened, duplicate, closed] = await Promise.all([
          invoke(15, { instanceId, rendererOrigin: "http://127.0.0.1:6001" }),
          invoke(15, { instanceId, rendererOrigin: "http://127.0.0.1:6001" })
            .then(value => ({ value }), error => ({ error: error.message })),
          invoke(16, { instanceId }),
        ]);
        transport.close();
        console.log(JSON.stringify({ pid: process.pid, models, description, opened, duplicate, closed }));
        process.exit(0);
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        // NODE_OPTIONS treats backslashes as escapes on Windows.
        NODE_OPTIONS: [process.env.NODE_OPTIONS,
          `--require="${preload.replaceAll("\\", "/")}"`].filter(Boolean).join(" "),
        CODEX_GATEWAY_TEST_PID_FILE: marker,
      },
    });
    assert.equal(run.status, 0, `Codex facade failed: ${run.error?.message || run.stderr}`);
    const result = JSON.parse(run.stdout.trim());
    const pids = readFileSync(marker, "utf8").trim().split(/\r?\n/).map(Number);
    assert.equal(pids.length, 1, "Host buffer must own one persistent extension process");
    assert.notEqual(pids[0], result.pid, "backend must have a different OS pid from caller");
    assert.equal(result.models.error, null);
    assert.equal(result.models.value.length, 7);
    assert.equal(result.description.pluginId, "codex-gateway");
    assert.equal(result.opened.ready, true);
    assert.match(result.opened.url, /^http:\/\/127\.0\.0\.1:\d+\//);
    assert.match(result.duplicate.error, /already exists/);
    assert.deepEqual(result.closed, { closed: true });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
