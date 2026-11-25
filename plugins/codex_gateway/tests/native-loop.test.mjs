import test from "node:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "../../..");
const executable = resolve(root, "build/Debug/sessions_v2_loop_gateway_probe.exe");
test("real native Session loop identity reaches gateway across tool/compaction/restart", {
  skip: process.env.HH_TEST_NATIVE_LOOP !== "1", timeout: 60000,
}, async () => {
  assert.ok(existsSync(executable), "Build sessions_v2_loop_gateway_probe before opting in");
  const child = spawn(process.execPath, [resolve(root, "package/sessions_v2/tests/run_loop_gateway_test.mjs"), executable],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", value => { output += value; });
  child.stderr.on("data", value => { output += value; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, output);
  assert.match(output, /NATIVE_LOOP_GATEWAY_PASS/);
});
