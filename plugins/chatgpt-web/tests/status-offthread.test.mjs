import { test } from "node:test";
import assert from "node:assert/strict";
import { setupStatus } from "../src/setup-panel.mjs";

test("ChatGPT setup status does not block the parent event loop during tunnel CLI inspection", async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  try {
    const status = await setupStatus();
    assert.equal(typeof status.ready, "boolean");
    assert.equal(typeof status.control?.ok, "boolean");
    assert.equal(typeof status.connection?.connected, "boolean");
    assert.ok(ticks >= 2, `status froze the parent event loop (ticks=${ticks})`);
  } finally { clearInterval(timer); }
});
