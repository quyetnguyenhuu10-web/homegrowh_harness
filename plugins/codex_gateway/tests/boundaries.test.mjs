import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

async function sources(directory) {
  const files = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) files.push(...await sources(path));
    else if (item.name.endsWith(".ts")) files.push(path);
  }
  return files;
}
test("Codex browser code depends on data-only protocol and presentation, never backend/Node", async () => {
  for (const folder of ["ui", "presentation"]) {
    for (const path of await sources(resolve(import.meta.dirname, "../src", folder))) {
      const code = await readFile(path, "utf8");
      assert.doesNotMatch(code, /(?:from|import)\s*["'][^"']*(?:backend\/|node:)/, path);
    }
  }
  const directory = await mkdtemp(join(tmpdir(), "codex-boundary-"));
  try {
    const output = join(directory, "ui.js");
    const result = spawnSync("bun", ["build", "src/ui/embedded.public.ts", "--target=browser",
      "--format=iife", "--outfile=" + output], { cwd: resolve(import.meta.dirname, ".."), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(await readFile(output, "utf8"), /createGateway|createCredentialManager|oauth\/token|node:worker_threads/);
    const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
    assert.equal(manifest.execution.entry, "./dist/index.mjs", "Loader uses compiled backend output");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
