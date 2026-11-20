import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

test("Codex backend mirrors are verifiable, never silently stale, and rebuilt only on request", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-backend-mirror-"));
  try {
    const scriptDir = join(root, "scripts"), sourceDir = join(root, "src", "backend");
    await mkdir(scriptDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    const script = join(scriptDir, "build-backend.mjs");
    await copyFile(fileURLToPath(new URL("../scripts/build-backend.mjs", import.meta.url)), script);
    const source = join(sourceDir, "identity.mts"), output = join(root, "dist", "backend", "identity.mjs");
    await writeFile(source, "export const version: number = 17;\n");
    const run = (...args) => spawnSync(process.execPath, [script, ...args], {
      cwd: root, encoding: "utf8", windowsHide: true,
    });

    assert.equal(run().status, 0);
    const original = await readFile(output, "utf8");
    assert.match(original, /^\/\/ Generated from backend\/identity\.mts/);
    assert.match(original, /export const version = 17/);
    assert.equal(run("--check").status, 0);
    assert.equal(await readFile(output, "utf8"), original);

    const corrupt = "export const version = 18;\n";
    await writeFile(output, corrupt);
    const mismatch = run("--check");
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /generated module differs/);
    assert.equal(await readFile(output, "utf8"), corrupt,
      "read-only check must not repair or overwrite a divergent runtime");
    assert.equal(run().status, 0);
    assert.equal(await readFile(output, "utf8"), original,
      "normal build restores the precise compiled artifact");

    await unlink(source);
    const orphan = run();
    assert.notEqual(orphan.status, 0);
    assert.match(orphan.stderr, /Orphaned generated Codex module/);
    assert.equal(await readFile(output, "utf8"), original,
      "orphan detection must not silently erase previous artifacts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
