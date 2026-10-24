import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parse } from "smol-toml"
import { readConfig } from "../../../package/chat-workspace/src/backend/config.js"
import { listModels } from "../../../lib/session-runtime-v2/src/static_config.public.js"

const root = resolve(import.meta.dir, "../../..")

test.skipIf(process.platform !== "win32")("Desktop seeds missing installed settings once without resetting model choices", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-desktop-settings-seed-"))
  const installedBin = join(directory, "bin")
  const configDir = join(directory, "configs")
  const originalExecutableDir = process.env.HH_EXECUTABLE_DIR
  try {
    await mkdir(installedBin, { recursive: true })
    await mkdir(configDir, { recursive: true })
    const originalRuntime = await readFile(join(root, "configs/runtimev2.toml"), "utf8")
    await writeFile(join(configDir, "runtimev2.toml"),
      originalRuntime.replaceAll("../executable/", "../bin/"))
    process.env.HH_EXECUTABLE_DIR = installedBin
    const config = await readConfig({ root })
    expect(config.runtimePath).toBe(resolve(configDir, "runtimev2.toml"))
    expect(config.nativeExecutable).toBe(resolve(installedBin, "homegrowth_harness.exe"))

    const settingsPath = join(configDir, "settings.toml")
    const settings = await readFile(settingsPath, "utf8")
    const loaded = parse(settings)
    expect(loaded.active_model).toBe("gpt-5.6-sol")
    expect(loaded.tool_definitions_path).toBe(resolve(installedBin,
      "tool_runtime_tools/src/tool_groups/standard.json").replaceAll("\\", "/"))
    const models = await listModels(config.runtimePath)
    expect(models.error).toBeNull()
    expect(models.value?.length).toBeGreaterThan(0)
    expect(await readFile(join(configDir, "COMPACTION.md"), "utf8"))
      .toBe(await readFile(join(root, "COMPACTION.md"), "utf8"))

    const customized = settings.replace('active_model = "gpt-5.6-sol"', 'active_model = "custom-user-choice"')
    await writeFile(settingsPath, customized)
    await readConfig({ root })
    expect(await readFile(settingsPath, "utf8")).toBe(customized)

    const customDir = join(directory, "custom")
    await mkdir(customDir)
    const customRuntime = join(customDir, "runtimev2.toml")
    await writeFile(customRuntime, originalRuntime)
    await readConfig({ root, runtimePath: customRuntime })
    expect(await Bun.file(join(customDir, "settings.toml")).exists()).toBe(false)
  } finally {
    if (originalExecutableDir === undefined) delete process.env.HH_EXECUTABLE_DIR
    else process.env.HH_EXECUTABLE_DIR = originalExecutableDir
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)
