import { test } from "node:test";
import assert from "node:assert/strict";
import { application as plugin } from "../dist/index.mjs";
import { runCodexSetupAction } from "../dist/backend/plugin.public.mjs";

test("Codex setup status keeps DPAPI and OAuth decrypt outside the parent event loop", async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  try {
    const result = await plugin.request("setup_status", {});
    assert.equal(typeof result.running, "boolean");
    assert.equal(typeof result.hasKey, "boolean");
    assert.equal(typeof result.authenticated, "boolean");
    assert.ok(ticks >= 2, `DPAPI/scrypt blocked the parent event loop (ticks=${ticks})`);
  } finally { clearInterval(timer); }
});

test("Codex secure key reads for explicit startup also stay off the Host event loop", async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  try {
    const secret = await runCodexSetupAction("local-key");
    assert.ok(secret === null || typeof secret === "string");
    assert.ok(ticks >= 2, `DPAPI key read froze the parent event loop (ticks=${ticks})`);
  } finally { clearInterval(timer); }
});
