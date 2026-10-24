import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("ChatGPT Web maps every API to one dedicated capability without leaking control APIs to models.register", async () => {
  const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
  const provided = manifest.capabilities.provides;
  const names = manifest.apis.map(api => api.name);
  const mapped = provided.flatMap(group => group.apis);
  assert.equal(new Set(names).size, names.length, "API names must be unique");
  assert.deepEqual([...mapped].sort(), [...names].sort(), "all APIs must have exactly one capability owner");

  const groups = Object.fromEntries(provided.map(group => [group.capability, group.apis]));
  assert.deepEqual([...groups["models.register"]].sort(), [
    "extension_models", "describe", "open", "close", "setup_status", "setup_test",
    "setup_connect", "setup_disconnect",
  ].sort());
  assert.deepEqual([...groups["chatgpt-web.provider"]].sort(),
    ["start", "status", "list_models", "stop", "get_error"].sort());
  assert.deepEqual([...groups["chatgpt-web.cos-control"]].sort(),
    ["steroids_status", "steroids_sessions", "steroids_session_events", "steroids_send_input",
      "steroids_session", "steroids_inputs", "steroids_transport_status"].sort());
  assert.equal(groups["models.register"].includes("steroids_send_input"), false);
});
