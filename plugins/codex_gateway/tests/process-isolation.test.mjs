import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("codex_gateway standalone process exposes HTTP, not a plugin loader", () => {
  const result=spawnSync(process.execPath,["--test","--test-name-pattern=^codex_gateway standalone HTTP",fileURLToPath(new URL("../../direct-entry.test.mjs",import.meta.url))],{encoding:"utf8",timeout:45000,windowsHide:true,env:{...process.env,NODE_TEST_CONTEXT:undefined}});
  assert.equal(result.status,0,result.stdout+"\n"+result.stderr);
  assert.match(result.stdout,/pass 1/);
});
