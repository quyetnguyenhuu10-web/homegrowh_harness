import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("syntax lint gate rejects a newly introduced unused variable", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const name = `lint_negative_${randomUUID().replaceAll("-", "")}.mjs`;
  const file = path.join(root, "scripts", "quality", name);
  writeFileSync(file, "const forgottenVariable = 1;\n", { flag: "wx" });
  try {
    const lint = spawnSync(process.execPath,
      [path.join(root, "scripts", "quality", "lint_ts.mjs"), "syntax"],
      { cwd: root, encoding: "utf8", timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(lint.status, 1, `lint must reject the new violation: ${lint.stderr}`);
    assert.match(lint.stderr, /NEW scripts\/quality\/lint_negative_.*no-unused-vars/);
  } finally {
    rmSync(file);
  }
});
