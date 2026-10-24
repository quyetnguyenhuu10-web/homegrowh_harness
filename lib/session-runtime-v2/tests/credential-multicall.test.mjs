import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { setCredential as setV2 } from "../dist/credential.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const harness = join(root, "executable", "homegrowth_harness.exe");
const oldCredential = join(root, "executable", "credential.exe");

function invoke(signature, operation) {
    const child = spawnSync(harness, ["--", "credential"], {
        input: JSON.stringify({ operation, signature }), encoding: "utf8",
        timeout: 10000, windowsHide: true,
    });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
    return JSON.parse(child.stdout);
}

test("Session V2 credential supports explicit multicall and legacy-path settings", { timeout: 20000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "hh-credential-dispatch-"));
    try {
        for (const [version, set] of [["multicall", setV2], ["legacy", setV2]]) {
            const signature = `hh/test/multicall-${version}-${randomUUID()}`;
            const key = `synthetic-secret-${randomUUID()}`;
            const config = join(dir, `${version}.toml`);
            // Both explicit commands and old-path compatibility are exercised.
            const path = version === "multicall" ? harness : oldCredential;
            const argumentsField = version === "multicall" ? ', arguments = ["--", "credential"]' : "";
            await writeFile(config, `[runtime]\nregistry_mode = "reconcile"\ncredential_executable = { path = ${JSON.stringify(path.replaceAll("\\", "/"))}${argumentsField} }\n`);
            try {
                const stored = await set(config, signature, key);
                assert.equal(stored.error, null, JSON.stringify(stored.error));
                assert.equal(stored.value, true);
                const checked = invoke(signature, "exists");
                assert.equal(checked.value, true);
                assert.equal(checked.error.type, "success");
            } finally {
                const erased = invoke(signature, "erase");
                assert.equal(erased.error.type, "success");
            }
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("nonzero process exit forwards six-field native HHError without exposing a secret", { timeout: 10000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "hh-credential-exit-"));
    try {
        const config = join(dir, "runtime.toml");
        await writeFile(config, `[runtime]\nregistry_mode = "reconcile"\ncredential_executable = { path = ${JSON.stringify(harness.replaceAll("\\", "/"))}, arguments = ["--", "unknown-credential-role"] }\n`);
        const secret = `synthetic-secret-${randomUUID()}`;
        for (const set of [setV2]) {
            const failed = await set(config, "hh/test/bad-role", secret);
            assert.equal(failed.value, null);
            assert.equal(failed.error.source, "homegrowth_harness");
            assert.equal(failed.error.operation, "dispatch");
            assert.equal(failed.error.type, "invalid_argument");
            assert.deepEqual(failed.error.causes, []);
            assert.equal(JSON.stringify(failed.error).includes(secret), false);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
