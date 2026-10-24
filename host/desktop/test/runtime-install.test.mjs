import assert from "node:assert/strict"
import { test } from "node:test"
import { resolve } from "node:path"
import {
  installedBinDirectory, installedExecutable, installedRuntimeConfig,
} from "../../../scripts/runtime-install.mjs"

test("production launchers and runtime config share one install root", () => {
  const previous = process.env.HH_EXECUTABLE_DIR
  const location = resolve(import.meta.dirname, "installation fixture with spaces", "bin")
  try {
    process.env.HH_EXECUTABLE_DIR = location
    assert.equal(installedBinDirectory(), location)
    assert.equal(installedExecutable("job_owner.exe"), resolve(location, "job_owner.exe"))
    assert.equal(installedExecutable("homegrowth_harness.exe"), resolve(location, "homegrowth_harness.exe"))
    assert.equal(installedRuntimeConfig(), resolve(location, "../configs/runtimev2.toml"))
  } finally {
    if (previous === undefined) delete process.env.HH_EXECUTABLE_DIR
    else process.env.HH_EXECUTABLE_DIR = previous
  }
})
