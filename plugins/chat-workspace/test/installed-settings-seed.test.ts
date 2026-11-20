import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { readConfig } from "../../../backend/src/backend/config.js"

const root = resolve(import.meta.dir, "../../..")

test("Chat Workspace reads only the chosen TOML files; installation scripts own path relocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-explicit-config-"))
  const configDir = join(directory, "config")
  try {
    await mkdir(configDir, { recursive: true })
    const template = await readFile(join(root, "configs/runtimev2.toml"), "utf8")
    const runtimePath = join(configDir, "runtimev2.toml")
    await writeFile(runtimePath, template.replaceAll("../executable/", "../native-bin/"))
    const selectedDatabase = join(directory, "user-selected-db")
    await writeFile(join(configDir, "conversation.toml"),
      `[storage]\nconversation_db_directory = ${JSON.stringify(selectedDatabase.replaceAll("\\", "/"))}\n`)
    const settings = join(configDir, "settings.toml")
    await writeFile(settings, "custom user model settings\n")
    const config = await readConfig({ root, runtimePath })
    expect(config.runtimePath).toBe(runtimePath)
    expect(config.nativeExecutable).toBe(resolve(directory, "native-bin/homegrowth_harness.exe"))
    expect(config.databaseRoot).toBe(resolve(selectedDatabase))
    expect(await readFile(settings, "utf8")).toBe("custom user model settings\n")
    // The runtime must not select a different config using environment vars.
    const former = process.env.HH_EXECUTABLE_DIR
    try {
      process.env.HH_EXECUTABLE_DIR = join(directory, "wrong-binary-dir")
      const again = await readConfig({ root, runtimePath })
      expect(again.nativeExecutable).toBe(config.nativeExecutable)
    } finally {
      if (former === undefined) delete process.env.HH_EXECUTABLE_DIR
      else process.env.HH_EXECUTABLE_DIR = former
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)
