import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (name) => readFileSync(resolve(root, name), "utf8");

test("obsolete standalone IPC packages cannot return as build dependencies", () => {
  assert.equal(existsSync(resolve(root, "lib/ipc")), false);
  assert.equal(existsSync(resolve(root, "lib/ipc-client")), false);

  const cmake = read("CMakeLists.txt");
  const sessionCmake = read("package/sessions_v2/CMakeLists.txt");
  for (const source of [cmake, sessionCmake]) {
    assert.doesNotMatch(source, /\bipc_client_typescript\b|add_subdirectory\s*\(\s*lib\/ipc\s*\)/);
    assert.doesNotMatch(source, /(?:^|\s)ipc(?=\s|\))/m);
  }
  assert.match(cmake, /add_subdirectory\s*\(\s*lib\/message_hub\s*\)/);
  assert.match(sessionCmake, /message_hub::message_hub/);

  const manifest = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(manifest.dependencies["@hh/ipc-client"], undefined);
  assert.equal(lock.packages[""].dependencies["@hh/ipc-client"], undefined);
  assert.equal(lock.packages["node_modules/@hh/ipc-client"], undefined);
});
