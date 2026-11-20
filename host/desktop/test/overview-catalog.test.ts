import { error as catalogError, object as catalogObject } from "@hh/desktop-protocol"
const testCatalogProtocol = { error: catalogError, object: catalogObject }
import { test, expect } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { createExtensionCatalog } from "../src/extension_catalog.owner.js"

const fixture = (extra: string) => `version = 1
[[extension]]
id = "sample"
name = "Sample"
version = "1"
description = "Independent contribution"
icon = "package"
location = "Right Panel"
capability = "panel.sample"
view = "right.panel"
logic = "embedded"
script = "embedded.js"
style = "embedded.css"
${extra}
`
const overview = { enabled: true, label: "Activity", icon: "package", summary: "text", action: "open-extension", target: "sample" }
const toml = (value: unknown) => `overview = ${JSON.stringify(value).replace(/"([a-z]+)":/g, "$1 = ")}`

test("Overview uses the same explicit TOML contract for shipped and published extensions", async () => {
  const base = resolve(import.meta.dir, "../../../.verify-audit")
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, "overview-catalog-"))
  try {
    const path = join(directory, "extension.toml")
    await writeFile(path, fixture(toml(overview)))
    const catalog = await createExtensionCatalog(path, directory, testCatalogProtocol)
    expect((await catalog.list())[0]?.overview).toEqual(overview)
    const translated = { ...overview, labels: { vi: "Hoạt động", en: "Activity" } }
    await writeFile(path, fixture(toml(translated)))
    expect((await catalog.list())[0]?.overview).toEqual(translated)
    expect(catalog.previewPublication("sample", fixture(toml(translated))).overview).toEqual(translated)
    const actionOnly = { ...translated, icon: "extension" }
    await writeFile(path, fixture(toml(actionOnly)))
    expect((await catalog.list())[0]?.overview).toEqual(actionOnly)
    expect(catalog.previewPublication("sample", fixture(toml(actionOnly))).overview).toEqual(actionOnly)
    await writeFile(path, fixture(toml(overview)))
    await writeFile(path, fixture('startup = "retain"\n' + toml(overview)))
    expect((await catalog.list())[0]?.startup).toBe("retain")
    expect(catalog.previewPublication("sample", fixture('startup = "retain"')).startup).toBe("retain")
    await writeFile(path, fixture(toml(overview)))
    expect(catalog.previewPublication("sample", fixture(toml(overview))).overview).toEqual(overview)
    expect((await catalog.list())[0]?.installed).toBe(false)
    await catalog.install("sample")
    expect((await catalog.requireInstalled("sample")).overview).toEqual(overview)
    await catalog.uninstall("sample")
    expect((await catalog.list())[0]?.installed).toBe(false)
    for (const invalid of [false, {}, { ...overview, enabled: false }, { ...overview, target: "github" },
      { ...overview, action: "spawn-git" }, { ...overview, summary: "html" }, { ...overview, icon: "<svg>" },
      { ...overview, label: "" }, { ...overview, lifecycle: "retain" }]) {
      await writeFile(path, fixture(toml(invalid)))
      await expect(catalog.list()).rejects.toThrow()
      expect(() => catalog.previewPublication("sample", fixture(toml(invalid)))).toThrow()
    }
    for (const declaration of ['startup = "eager"', 'startup = false']) {
      await writeFile(path, fixture(declaration))
      await expect(catalog.list()).rejects.toThrow("Invalid startup lifecycle")
    }
    for (const labels of [{ de: "Aktivität" }, { vi: "" }, { en: 19 }]) {
      await writeFile(path, fixture(toml({ ...overview, labels })))
      await expect(catalog.list()).rejects.toThrow("Invalid Overview contribution")
    }
    await writeFile(path, fixture(""))
    expect((await catalog.list())[0]?.overview).toBeUndefined()
  } finally { await rm(directory, { recursive: true, force: true }) }
})
