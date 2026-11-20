import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { javascriptSources } from "../../../package/chat-workspace/scripts/check-source.ts";

test("Chat Workspace forbids every JS variant in all source owners, including untracked files", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-ts-only-"));
  try {
    const files = ["src/new.js", "src/view.jsx", "src/nested/worker.mjs", "internal/session/src/worker.cjs",
      "lib/example/src/upper.JS", "src/dist/not-generated.js", "src/okay.ts", "src/okay.tsx", "tests/fixture.js", "scripts/build.mjs",
      "dist/runtime.js", "internal/session/dist/runtime.js", "node_modules/dependency/src/index.js"];
    for (const file of files) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), "");
    }
    assert.deepEqual(await javascriptSources(root), files.slice(0, 6).sort());
    for (const file of files.slice(0, 6)) await rm(join(root, file));
    assert.deepEqual(await javascriptSources(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
