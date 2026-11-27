import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSource } from "../scripts/check-source.ts";
test("browser standalone process exposes HTTP, not a plugin loader", () => {
  const result=spawnSync(process.execPath,["--test","--test-name-pattern=^browser standalone HTTP",fileURLToPath(new URL("../../direct-entry.test.mjs",import.meta.url))],{encoding:"utf8",timeout:45000,windowsHide:true,env:{...process.env,NODE_TEST_CONTEXT:undefined}});
  assert.equal(result.status,0,result.stdout+"\n"+result.stderr);
  assert.match(result.stdout,/pass 1/);
});
test("Browser rejects JS/MJS/CJS files outside generated dist, except its direct entry", async()=>{
  await checkSource();const root=await mkdtemp(join(tmpdir(),"hh-browser-typescript-"));
  try {await writeFile(join(root,"illegal.mjs"),"export const illegal = true;");await assert.rejects(checkSource(root),/TypeScript source/);}
  finally {await rm(root,{recursive:true,force:true});}
});
