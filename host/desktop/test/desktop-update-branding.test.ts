import { test, expect, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import https from "node:https"
import { normalize_error } from "@hh/error-contract"
import { createDesktopUpdateOwner, setupFileName } from "../src/desktop_update.owner.ts"

test("update asset spelling transition preserves legacy downloads and prefers canonical pairs", async () => {
  const canonical = setupFileName("1.0.5")
  const legacy = "Homegrowh-Harness-Setup-1.0.5-win-x64.exe"
  expect(canonical).toBe("Homegrowth-Harness-Setup-1.0.5-win-x64.exe")
  for (const [names, chosen] of [[[canonical], canonical], [[legacy], legacy], [[legacy, canonical], canonical]] as const) {
    const root = mkdtempSync(join(tmpdir(), "hh-update-branding-"))
    mkdirSync(join(root, "app"))
    writeFileSync(join(root, ".homegrowh-managed-install"), "HomegrowhHarness:NSIS:1")
    const base = "https://github.com/quyetnguyenhuu10-web/homegrowth-harness-release/releases/download/v1.0.5/"
    const releases = JSON.stringify([{ tag_name: "v1.0.5", draft: false, prerelease: false,
      assets: names.flatMap(name => [{ name, size: 100, browser_download_url: base + name },
        { name: name + ".sha256", size: 130, browser_download_url: base + name + ".sha256" }]) }])
    const urls: string[] = []
    const request = Object.assign(new EventEmitter(), { setTimeout: () => request })
    const mock = spyOn(https, "get").mockImplementation((url: any, _options: any, callback: any) => {
      urls.push(String(url))
      const response = Readable.from([urls.length === 1 ? releases : "checksum fixture refusal"])
      Object.assign(response, { statusCode: urls.length === 1 ? 200 : 403,
        statusMessage: "fixture", headers: {} })
      queueMicrotask(() => callback(response))
      return request as any
    })
    const local = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = root
    try {
      const owner = createDesktopUpdateOwner({ window: () => null, version: () => "1.0.4",
        executable: () => join(root, "app", "Homegrowh Harness.exe"),
        normalizeError: normalize_error, quit: () => {} })
      expect((await owner.check()).phase).toBe("available")
      expect((await owner.download()).phase).toBe("error")
      expect(urls[1]).toBe(base + chosen + ".sha256")
    } finally {
      mock.mockRestore()
      if (local === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = local
      rmSync(root, { recursive: true, force: true })
    }
  }
})
