import { test } from "node:test";
import assert from "node:assert/strict";

import { setCredential as directCredential } from "../dist/credential.js";
import { setCredential as publicCredential } from "../dist/session_api.public.js";
import { runtimeExecutableRequirement, runtimeRequirement } from "../dist/settings.js";
import { runCredential } from "../dist/run_credential.js";

test("legacy and Public credential entrypoints retain one canonical operation", () => {
    assert.strictEqual(directCredential, publicCredential);
    assert.equal(typeof runtimeExecutableRequirement, "function");
    assert.equal(typeof runtimeRequirement, "function");
    assert.equal(typeof runCredential, "function");
});
