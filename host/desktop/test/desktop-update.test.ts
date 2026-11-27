import { test, expect, spyOn } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve, join } from "node:path"
import { tmpdir } from "node:os"
import https from "node:https"
import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import { spawnSync } from "node:child_process"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { APPLY_SCRIPT, createDesktopUpdateOwner, githubHttpFailure,
  compareReleaseVersions, parseReleaseVersion, parseSetupChecksum,
  setupFileName, UPDATE_REPOSITORY } from "../src/desktop_update.owner.ts"
import { desktopUpdateMessage, desktopUpdateText } from "../../renderer/src/desktop_update_view.owner.ts"

const root = resolve(import.meta.dir, "../../..")

test("updater pins its own release repository and only accepts SemVer", () => {
  expect(UPDATE_REPOSITORY).toBe("quyetnguyenhuu10-web/homegrowth-harness-release")
  expect(parseReleaseVersion("v1.2.3")).toBe("1.2.3")
  expect(parseReleaseVersion("v1.2.3-internal.1")).toBe("1.2.3-internal.1")
  expect(parseReleaseVersion("../evil")).toBeNull()
  expect(parseReleaseVersion("1.2.3/evil")).toBeNull()
  expect(parseReleaseVersion("1.2")).toBeNull()
})

test("updater correctly orders stable and internal prerelease versions", () => {
  expect(compareReleaseVersions("v1.0.1", "1.0.0")).toBeGreaterThan(0)
  expect(compareReleaseVersions("1.0.0-internal.10", "1.0.0-internal.2")).toBeGreaterThan(0)
  expect(compareReleaseVersions("1.0.0-alpha-beta.2", "1.0.0-alpha-beta.1")).toBeGreaterThan(0)
  expect(compareReleaseVersions("1.0.0", "1.0.0-internal.99")).toBeGreaterThan(0)
  expect(compareReleaseVersions("1.0.0-internal.1", "1.0.0-internal.1")).toBe(0)
  expect(compareReleaseVersions("0.9.9", "1.0.0")).toBeLessThan(0)
})

test("updater requires a matching filename and a strict SHA-256 manifest", () => {
  const filename = setupFileName("1.0.1")
  const checksum = "a".repeat(64)
  expect(filename).toBe("Homegrowth-Harness-Setup-1.0.1-win-x64.exe")
  expect(parseSetupChecksum(`${checksum} *${filename}\n`, filename)).toBe(checksum)
  expect(() => parseSetupChecksum(`${checksum} *other.exe`, filename)).toThrow()
  expect(() => parseSetupChecksum(`${checksum} *${filename}\nextra`, filename)).toThrow()
})

test("Host update button belongs to the physical rail and the Host IPC", () => {
  const frame = readFileSync(resolve(root, "host/renderer/src/workspace_frame.owner.ts"), "utf8")
  const main = readFileSync(resolve(root, "host/desktop/src/desktop_host.public.ts"), "utf8")
  const preload = readFileSync(resolve(root, "host/renderer/src/renderer_bootstrap.public.ts"), "utf8")
  const css = readFileSync(resolve(root, "host/renderer/src/desktop_update.css"), "utf8")
  expect(frame).toContain('id="hh-host-update-button"')
  expect(frame).toContain('id="hh-host-update-popup"')
  expect(main).toContain('ipcMain.handle("desktop:app-update"')
  expect(preload).toContain("installDesktopUpdateViewOwner")
  expect(css).toMatch(/#hh-host-update-button\s*\{[^}]*width:20px; height:20px;/)
  expect(css).toMatch(/#hh-host-update-button svg\s*\{[^}]*width:14px; height:14px;/)
  expect(css).not.toContain("#hh-host-update-button::before")
})

test("update progress is localized in both Host languages without changing the download percentage", () => {
  const status = { phase: "downloading" as const, currentVersion: "1.0.0",
    latestVersion: "1.0.1", progress: 37, message: "" }
  expect(desktopUpdateMessage("vi", status)).toContain("tự mở lại")
  expect(desktopUpdateMessage("en", status)).toContain("restart")
  expect(desktopUpdateText("vi").download).toContain("Tải")
  expect(desktopUpdateText("en").download).toContain("Download")
  const error = { source: "app_update", operation: "fetch_installer", type: "http_error",
    message: "HTTP 404", data: [{ status_code: 404 }], causes: [] }
  expect(desktopUpdateMessage("en", { ...status, phase: "error", error }))
    .toContain("Update failed: HTTP 404")
  const view = readFileSync(resolve(root, "host/renderer/src/desktop_update_view.owner.ts"), "utf8")
  const preload = readFileSync(resolve(root, "host/renderer/src/renderer_bootstrap.public.ts"), "utf8")
  expect(view).toContain("deps.language.subscribe")
  expect(preload).toContain("language: languageOwner")
})

test("GitHub rate-limit during a version check is not reported as a failed installation", () => {
  const status = { phase: "check_unavailable" as const, currentVersion: "1.0.1",
    reason: "rate_limit" as const, detail: "GitHub API rate limit reached (HTTP 403)", message: "" }
  const vi = desktopUpdateMessage("vi", status)
  const en = desktopUpdateMessage("en", status)
  expect(vi).toContain("GitHub")
  expect(vi).toContain("Bản đã cài vẫn hoạt động")
  expect(vi).not.toContain("Cập nhật thất bại")
  expect(en).toContain("installed version still works")
  expect(en).not.toContain("Update failed")
  expect(desktopUpdateMessage("vi", { ...status, reason: "request_error" }))
    .toContain("Chưa thể kiểm tra")
  const owner = readFileSync(resolve(root, "host/desktop/src/desktop_update.owner.ts"), "utf8")
  expect(owner).toContain('phase: "check_unavailable", currentVersion, reason, error')
  const httpError = githubHttpFailure(
    new URL("https://api.github.com/repos/example/releases?auth=secret"), 1, 403,
    "Forbidden", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1794406546",
      "x-github-request-id": "req-123" }, '{"message":"API rate limit exceeded"}')
  expect(is_hh_error(httpError)).toBe(true)
  expect(httpError).toMatchObject({ source: "app_update", operation: "http_request",
    type: "http_error", message: "GitHub returned HTTP 403", causes: [] })
  expect(httpError.data[0]).toMatchObject({
    url: "https://api.github.com/repos/example/releases", status_code: 403,
    rate_limited: true, body: '{"message":"API rate limit exceeded"}',
    response_headers: { "x-ratelimit-remaining": "0", "x-github-request-id": "req-123" },
  })
  expect(JSON.stringify(httpError)).not.toContain("auth=secret")
  const unknown403 = githubHttpFailure(new URL("https://api.github.com/repos/example/releases"),
    0, 403, "Forbidden", {}, "Access denied")
  expect(unknown403.data[0]).toMatchObject({ status_code: 403, rate_limited: false })
  const nested = { source: "app_update", operation: "check_updates", type: "dependency_error",
    message: "Unable to check GitHub releases", data: [{ current_version: "1.0.1" }], causes: [httpError] }
  expect(is_hh_error(nested)).toBe(true)
  expect(nested.causes[0]).toBe(httpError)
  const frame = readFileSync(resolve(root, "host/renderer/src/workspace_frame.owner.ts"), "utf8")
  expect(frame).toContain('id="hh-host-update-error-json"')
  expect(frame).toContain('id="hh-host-update-error-copy"')
})

test("real updater check preserves a rate-limited HTTP response as a nested HHError", async () => {
  const temp = mkdtempSync(join(tmpdir(), "hh-update-error-"))
  mkdirSync(join(temp, "app"))
  writeFileSync(join(temp, ".homegrowh-managed-install"), "HomegrowhHarness:NSIS:1")
  const request = Object.assign(new EventEmitter(), { setTimeout: () => request })
  const mock = spyOn(https, "get").mockImplementation((_url: any, _options: any, callback: any) => {
    const response = Readable.from(['{"message":"API rate limit exceeded"}'])
    Object.assign(response, { statusCode: 403, statusMessage: "Forbidden", headers: {
      "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1794406546",
      "x-github-request-id": "request-abc", "content-type": "application/json",
    } })
    queueMicrotask(() => callback(response))
    return request as any
  })
  try {
    const owner = createDesktopUpdateOwner({ window: () => null, version: () => "1.0.1",
      normalizeError: normalize_error,
      executable: () => join(temp, "app", "Homegrowh Harness.exe"), quit: () => {} })
    const status = await owner.check()
    expect(status.phase).toBe("check_unavailable")
    expect(status.reason).toBe("rate_limit")
    expect(is_hh_error(status.error)).toBe(true)
    expect(status.error?.operation).toBe("check_updates")
    expect(status.error?.causes[0]?.operation).toBe("http_request")
    expect(status.error?.causes[0]?.type).toBe("http_error")
    expect(status.error?.causes[0]?.data[0]).toMatchObject({
      status_code: 403, rate_limited: true, body: '{"message":"API rate limit exceeded"}',
      response_headers: { "x-github-request-id": "request-abc" },
    })
    expect(JSON.parse(JSON.stringify(status.error)).causes[0].data[0].status_code).toBe(403)
  } finally {
    mock.mockRestore()
    rmSync(temp, { recursive: true, force: true })
  }
})

test("a failed checksum fetch keeps download stage and original HTTP diagnostics", async () => {
  const temp = mkdtempSync(join(tmpdir(), "hh-update-download-"))
  mkdirSync(join(temp, "app"))
  writeFileSync(join(temp, ".homegrowh-managed-install"), "HomegrowhHarness:NSIS:1")
  const name = "Homegrowh-Harness-Setup-1.0.2-win-x64.exe"
  const base = "https://github.com/quyetnguyenhuu10-web/homegrowth-harness-release/releases/download/v1.0.2/"
  const releases = JSON.stringify([{ tag_name: "v1.0.2", draft: false, prerelease: false,
    assets: [{ name, size: 100, browser_download_url: base + name },
      { name: name + ".sha256", size: 130, browser_download_url: base + name + ".sha256" }] }])
  const previousLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = temp
  const request = Object.assign(new EventEmitter(), { setTimeout: () => request })
  let calls = 0
  const mock = spyOn(https, "get").mockImplementation((_url: any, _options: any, callback: any) => {
    calls++
    const response = Readable.from([calls === 1 ? releases : '{"message":"secondary rate limit"}'])
    Object.assign(response, { statusCode: calls === 1 ? 200 : 403,
      statusMessage: calls === 1 ? "OK" : "Forbidden",
      headers: calls === 1 ? {} : { "x-ratelimit-remaining": "0",
        "x-github-request-id": "checksum-request-789" } })
    queueMicrotask(() => callback(response))
    return request as any
  })
  try {
    const owner = createDesktopUpdateOwner({ window: () => null, version: () => "1.0.1",
      normalizeError: normalize_error,
      executable: () => join(temp, "app", "Homegrowh Harness.exe"), quit: () => {} })
    expect((await owner.check()).phase).toBe("available")
    const result = await owner.download()
    expect(calls).toBe(2)
    expect(result.phase).toBe("error")
    expect(is_hh_error(result.error)).toBe(true)
    expect(result.error?.operation).toBe("download_update")
    expect(result.error?.data[0]).toMatchObject({ step: "fetch_checksum",
      target_version: "1.0.2", asset: name })
    expect(result.error?.causes[0]?.operation).toBe("http_request")
    expect(result.error?.causes[0]?.data[0]).toMatchObject({
      status_code: 403, url: base + name + ".sha256",
      body: '{"message":"secondary rate limit"}',
      response_headers: { "x-github-request-id": "checksum-request-789" },
    })
  } finally {
    mock.mockRestore()
    if (previousLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previousLocal
    rmSync(temp, { recursive: true, force: true })
  }
})

test("detached updater helper logs canonical HHError with failing stage and native cause", () => {
  const temp = mkdtempSync(join(tmpdir(), "hh-update-helper-error-"))
  const script = join(temp, "apply-update.cjs")
  const log = join(temp, "update.log")
  try {
    writeFileSync(script, APPLY_SCRIPT)
    copyFileSync(resolve(root, "package/error_contract/dist/error.public.js"), join(temp, "error-contract.mjs"))
    writeFileSync(join(temp, "apply-update.json"), JSON.stringify({
      installer: join(temp, "setup.exe"), sha256: "a".repeat(64),
      installDir: join(temp, "not-installed"), parentPid: 99999999,
      log, taskName: "HHUpdaterTest-NotCreated",
    }))
    const child = spawnSync("node.exe", [script], { windowsHide: true, encoding: "utf8", timeout: 12000 })
    expect(child.status).toBe(1)
    const line = readFileSync(log, "utf8").trim().split(/\r?\n/).at(-1)!
    const payload = JSON.parse(line.slice(line.indexOf("{")))
    expect(payload.event).toBe("update_failed")
    expect(is_hh_error(payload.error)).toBe(true)
    expect(payload.error.operation).toBe("apply_update")
    expect(payload.error.data).toMatchObject([{ step: "validate_managed_installation" }])
    expect(payload.error.causes[0].operation).toBe("validate_managed_installation")
    expect(payload.error.causes[0].data[0]).toMatchObject({ code: "ENOENT" })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test("verified download hands off to visible NSIS with no path prompts or user-data rewrite", () => {
  const update = readFileSync(resolve(root, "host/desktop/src/desktop_update.owner.ts"), "utf8")
  const main = readFileSync(resolve(root, "host/desktop/src/desktop_host.public.ts"), "utf8")
  const installer = readFileSync(resolve(root, "scripts/release/installer.nsi"), "utf8")
  expect(main).toContain('result.phase === "ready" ? await updates.install() : result')
  expect(update).toContain('["/UPDATE", "/D=" + config.installDir]')
  expect(update).toContain('windowsHide: false')
  expect(update).toContain('"/IT"')
  expect(update).not.toContain('["/S", "/D=" + config.installDir]')
  expect(installer).toContain('StrCmp $UpdateMode "1" updateRuntime')
  expect(installer).toContain('StrCmp $UpdateMode "1" invalid')
  expect(installer).toContain('Function SkipPageOnUpdate')
  expect(installer).toContain('SetAutoClose true')
  expect(installer).toContain('!insertmacro MUI_LANGUAGE "Vietnamese"')
})
