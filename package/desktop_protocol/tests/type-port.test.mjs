import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

test("public /types entry is declaration-only and unavailable to runtime module resolution", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.deepEqual(manifest.exports["./types"], { types: "./dist/protocol.contract.d.ts" });
    const source = readFileSync(join(root, "src/protocol.contract.ts"), "utf8");
    const emitted = stripTypeScriptTypes(source).replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "").trim();
    assert.equal(emitted, "");
    assert.throws(() => import.meta.resolve("@hh/desktop-protocol/types"), {
        code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    });
});

test("public type entry matches the original types and rejects malformed shapes", () => {
    const compiler = join(dirname(require.resolve("typescript/package.json")), "bin/tsc");
    const result = spawnSync(process.execPath, [compiler, "-p", "tests/contracts/tsconfig.json"], {
        cwd: root, encoding: "utf8", timeout: 60000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
});
