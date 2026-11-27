import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { copyFile, mkdir, readFile, readdir, rm, rename, stat, writeFile } from "node:fs/promises"
import https from "node:https"
import { dirname, join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { Transform } from "node:stream"
import { promisify } from "node:util"
import type { BrowserWindow } from "electron"
import type { ProtocolError as HHError } from "@hh/desktop-protocol/types"
import type { DesktopUpdateStatus as UpdateStatus } from "../../renderer/src/desktop_update.contract.js"

type DesktopUpdateStatus = UpdateStatus<HHError>
type NormalizeError = (cause: unknown, context: { source: string; operation: string;
  data?: unknown[] }) => HHError

export const UPDATE_REPOSITORY = "quyetnguyenhuu10-web/homegrowth-harness-release"
export const UPDATE_API = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases?per_page=30`

export function parseReleaseVersion(tag: string): string | null {
  const version = tag.startsWith("v") ? tag.slice(1) : tag
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) return null
  if (version.split(/[.-]/).slice(0, 3).some(part => !Number.isSafeInteger(Number(part)))) return null
  return version
}

/** Compare SemVer versions, including prereleases, without a runtime dependency. */
export function compareReleaseVersions(left: string, right: string): number {
  const a = parseReleaseVersion(left), b = parseReleaseVersion(right)
  if (!a || !b) throw new Error("Invalid release version")
  const separatorA = a.indexOf("-"), separatorB = b.indexOf("-")
  const mainA = separatorA < 0 ? a : a.slice(0, separatorA)
  const mainB = separatorB < 0 ? b : b.slice(0, separatorB)
  const preA = separatorA < 0 ? undefined : a.slice(separatorA + 1)
  const preB = separatorB < 0 ? undefined : b.slice(separatorB + 1)
  const numbersA = mainA.split(".").map(Number), numbersB = mainB.split(".").map(Number)
  for (let index = 0; index < 3; index++) {
    if (numbersA[index] !== numbersB[index]) return numbersA[index] > numbersB[index] ? 1 : -1
  }
  if (preA === undefined || preB === undefined) return preA === preB ? 0 : preA === undefined ? 1 : -1
  const partsA = preA.split("."), partsB = preB.split(".")
  for (let index = 0; index < Math.min(partsA.length, partsB.length); index++) {
    if (partsA[index] === partsB[index]) continue
    const na = /^(0|[1-9]\d*)$/.test(partsA[index])
    const nb = /^(0|[1-9]\d*)$/.test(partsB[index])
    if (na && nb) {
      const leftNumber = BigInt(partsA[index]), rightNumber = BigInt(partsB[index])
      return leftNumber > rightNumber ? 1 : -1
    }
    if (na !== nb) return na ? -1 : 1
    return partsA[index] > partsB[index] ? 1 : -1
  }
  return Math.sign(partsA.length - partsB.length)
}

export function setupFileName(version: string): string {
  if (!parseReleaseVersion(version)) throw new Error("Invalid setup version")
  return `Homegrowth-Harness-Setup-${version}-win-x64.exe`
}

export function parseSetupChecksum(raw: string, filename: string): string {
  const lines = raw.trim().split(/\r?\n/)
  if (lines.length !== 1) throw new Error("Invalid setup SHA-256 file")
  const line = /^([0-9a-fA-F]{64}) \*([^\\/\r\n]+)$/.exec(lines[0])
  if (!line || line[2] !== filename) throw new Error("Checksum does not match expected setup filename")
  return line[1].toLowerCase()
}

type Asset = { name: string; size: number; browser_download_url: string; digest?: string }
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] }
type Candidate = { version: string; installer: Asset; checksum: Asset }
const MAX_SETUP_BYTES = 2 * 1024 * 1024 * 1024
const run = promisify(execFile)

const diagnosticUrl = (url: URL) => url.origin + url.pathname // no signed redirect query/auth token

const updateError = (operation: string, type: string, message: string,
  data: unknown[] = [], causes: HHError[] = []): HHError =>
  ({ source: "app_update", operation, type, message, data, causes })

const rateLimited = (error: HHError): boolean => error.data.some(entry =>
  typeof entry === "object" && entry !== null && "rate_limited" in entry &&
  entry.rate_limited === true) || error.causes.some(rateLimited)

/** Capture GitHub HTTP details before discarding the response; never flatten to Error.message. */
export function githubHttpFailure(url: URL, depth: number, statusCode: number,
  statusMessage: string | undefined, headers: import("node:http").IncomingHttpHeaders,
  body: string): HHError {
  const remaining = headers["x-ratelimit-remaining"]
  const isLimited = statusCode === 429 || (statusCode === 403 && remaining === "0")
  return updateError("http_request", "http_error", `GitHub returned HTTP ${statusCode}`, [{
    method: "GET", url: diagnosticUrl(url), redirect_depth: depth, status_code: statusCode,
    status_message: statusMessage ?? null,
    rate_limited: isLimited, body,
    response_headers: {
      "x-github-request-id": headers["x-github-request-id"] ?? null,
      "x-ratelimit-limit": headers["x-ratelimit-limit"] ?? null,
      "x-ratelimit-remaining": remaining ?? null,
      "x-ratelimit-reset": headers["x-ratelimit-reset"] ?? null,
      "x-ratelimit-resource": headers["x-ratelimit-resource"] ?? null,
      "retry-after": headers["retry-after"] ?? null,
      "content-type": headers["content-type"] ?? null,
    },
  }])
}

function allowedDownloadUrl(value: string, normalize_error: NormalizeError): URL {
  let url: URL
  try { url = new URL(value) }
  catch (cause) {
    throw normalize_error(cause, { source: "app_update", operation: "parse_download_url",
      data: [{ url_length: value.length }] })
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
    !(url.hostname === "github.com" || url.hostname === "api.github.com" ||
      url.hostname.endsWith(".githubusercontent.com"))) throw updateError("validate_download_url",
        "validation_error", "Untrusted release download URL", [{ protocol: url.protocol,
          hostname: url.hostname, port: url.port, has_auth: !!(url.username || url.password),
          has_fragment: !!url.hash }])
  return url
}

function releaseAssetUrl(raw: string, version: string, filename: string,
  normalize_error: NormalizeError): URL {
  let url: URL
  try { url = allowedDownloadUrl(raw, normalize_error) }
  catch (cause) {
    throw updateError("validate_release_asset", "dependency_error", "Invalid release asset URL",
      [{ release_version: version, filename }], [normalize_error(cause, {
        source: "app_update", operation: "validate_download_url" })])
  }
  const expected = `/${UPDATE_REPOSITORY}/releases/download/`
  if (url.hostname !== "github.com" || !url.pathname.startsWith(expected) ||
    !url.pathname.endsWith(`/${filename}`) ||
    decodeURIComponent(url.pathname.slice(expected.length, -filename.length - 1)) !== `v${version}` &&
    decodeURIComponent(url.pathname.slice(expected.length, -filename.length - 1)) !== version)
    throw updateError("validate_release_asset", "validation_error",
      "Release asset URL does not belong to the configured repository/version",
      [{ release_version: version, filename, url: diagnosticUrl(url), repository: UPDATE_REPOSITORY }])
  return url
}

async function openHttps(url: URL, normalize_error: NormalizeError,
  depth = 0): Promise<import("node:http").IncomingMessage> {
  if (depth > 5) throw updateError("follow_redirect", "protocol_error",
    "Too many release redirects", [{ url: diagnosticUrl(url), redirect_depth: depth }])
  const response = await new Promise<import("node:http").IncomingMessage>((done, fail) => {
    const request = https.get(url, { headers: {
      "User-Agent": "Homegrowh-Harness-Internal-Updater",
      "Accept": url.hostname === "api.github.com" ? "application/vnd.github+json" : "application/octet-stream",
      "Accept-Encoding": "identity",
    } }, done)
    request.setTimeout(30_000, () => request.destroy(new Error("Release request timed out")))
    request.once("error", fail)
  }).catch(cause => {
    throw normalize_error(cause, { source: "app_update", operation: "http_request",
      data: [{ method: "GET", url: diagnosticUrl(url), redirect_depth: depth }] })
  })
  if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
    const location = response.headers.location
    response.resume()
    if (!location) throw updateError("follow_redirect", "protocol_error",
      "Release redirect has no location", [{ url: diagnosticUrl(url), status_code: response.statusCode }])
    return openHttps(allowedDownloadUrl(new URL(location, url).href, normalize_error),
      normalize_error, depth + 1)
  }
  if (response.statusCode !== 200) {
    const statusCode = response.statusCode ?? 0
    // Capture up to 4 KiB of diagnostic body, without retaining unbounded responses.
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of response) {
      const part = Buffer.from(chunk)
      chunks.push(part.subarray(0, Math.max(0, 4096 - length)))
      length += part.length
      if (length >= 4096) break // Breaking the iterator closes the response safely.
    }
    throw githubHttpFailure(url, depth, statusCode, response.statusMessage,
      response.headers, Buffer.concat(chunks).toString("utf8"))
  }
  return response
}

async function readSmall(url: URL, normalize_error: NormalizeError,
  limit = 512 * 1024): Promise<string> {
  const response = await openHttps(url, normalize_error)
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of response) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > limit) {
      response.destroy()
      throw updateError("read_http_response", "validation_error",
        "GitHub response exceeds safe size", [{ url: diagnosticUrl(url), limit_bytes: limit,
          received_bytes: size }])
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function candidateFromRelease(input: unknown, normalize_error: NormalizeError): Candidate | null {
  if (!input || typeof input !== "object") return null
  const release = input as Release
  if (release.draft || typeof release.tag_name !== "string" || !Array.isArray(release.assets)) return null
  const version = parseReleaseVersion(release.tag_name)
  if (!version) return null
  const canonical = setupFileName(version)
  const legacy = `Homegrowh-Harness-Setup-${version}-win-x64.exe`
  // Prefer the corrected spelling; accept legacy releases only as a complete
  // installer/checksum pair. Never mix checksum filenames across spellings.
  const filename = [canonical, legacy].find(name =>
    release.assets.some(asset => asset?.name === name) &&
    release.assets.some(asset => asset?.name === name + ".sha256"))
  if (!filename) return null
  const installer = release.assets.find(asset => asset?.name === filename)
  const checksum = release.assets.find(asset => asset?.name === filename + ".sha256")
  if (!installer || !checksum || !Number.isSafeInteger(installer.size) ||
      installer.size <= 0 || installer.size > MAX_SETUP_BYTES ||
      typeof installer.browser_download_url !== "string" ||
      typeof checksum.browser_download_url !== "string") return null
  releaseAssetUrl(installer.browser_download_url, version, filename, normalize_error)
  releaseAssetUrl(checksum.browser_download_url, version, filename + ".sha256", normalize_error)
  return { version, installer, checksum }
}

async function sha256File(path: string): Promise<string> {
  const { createReadStream } = await import("node:fs")
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

export const APPLY_SCRIPT = String.raw`"use strict";
// Runs from an updater-owned copy of bundled Node, never from the installed
// app directory which the NSIS updater needs to replace.
const { createReadStream, readFileSync, appendFileSync, existsSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { join, dirname } = require("node:path");
const config = JSON.parse(readFileSync(join(__dirname, "apply-update.json"), "utf8"));
const log = message => appendFileSync(config.log, new Date().toISOString() + " " + message + "\n");
const sleep = milliseconds => new Promise(done => setTimeout(done, milliseconds));
let step = "wait_for_host_exit";
function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}
async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function apply(normalize_error) {
  const deadline = Date.now() + 180000;
  while (isAlive(config.parentPid) && Date.now() < deadline) await sleep(500);
  if (isAlive(config.parentPid)) throw Error("Harness did not exit in time");
  await sleep(1500);
  step = "validate_managed_installation";
  if (readFileSync(join(config.installDir, ".homegrowh-managed-install"), "utf8").trim()
      !== "HomegrowhHarness:NSIS:1") throw Error("Installation marker changed");
  step = "verify_installer_sha256";
  if (await digest(config.installer) !== config.sha256) throw Error("Installer SHA-256 changed");
  // NSIS /D= must be the LAST parameter, passed verbatim without quoting,
  // including when the chosen installation directory contains spaces.
  // Visible NSIS progress, but all first-install selection pages are skipped.
  // NSIS validates the exact managed install location; no user data is reset.
  step = "execute_nsis";
  const outcome = spawnSync(config.installer, ["/UPDATE", "/D=" + config.installDir], {
    windowsVerbatimArguments: true, windowsHide: false, stdio: "ignore", timeout: 1200000,
  });
  if (outcome.error) throw outcome.error;
  if (outcome.status !== 0) {
    const failure = Error("Installer returned a nonzero exit code");
    failure.exit_code = outcome.status;
    failure.signal = outcome.signal;
    failure.installer = config.installer;
    throw failure;
  }
  step = "relaunch_application";
  const executable = join(config.installDir, "app", "Homegrowh Harness.exe");
  if (!existsSync(executable)) throw Error("Updated Harness executable is missing");
  log("Update installed successfully");
  const child = spawn(executable, [], { cwd: dirname(executable), detached: true, stdio: "ignore" });
  child.once("error", cause => log(JSON.stringify({ event: "relaunch_failed",
    error: normalize_error(cause, { source: "app_update_helper", operation: "relaunch_application",
      data: [{ executable }] }) })));
  child.unref();
}
async function run() {
  const { normalize_error } = await import("./error-contract.mjs");
  try { await apply(normalize_error); }
  catch (cause) {
    const underlying = normalize_error(cause, { source: "app_update_helper", operation: step,
      data: [{ installer: config.installer, install_directory: config.installDir,
        parent_pid: config.parentPid }] });
    const error = { source: "app_update", operation: "apply_update", type: "dependency_error",
      message: "The scheduled update did not complete", data: [{ step }], causes: [underlying] };
    log(JSON.stringify({ event: "update_failed", error }));
    process.exitCode = 1;
  }
}
run().catch(cause => {
  log(JSON.stringify({ event: "update_failed", error: {
    source: "app_update_helper", operation: "load_error_contract", type: "dependency_error",
    message: "Updater could not load the canonical error contract",
    data: [{ module: "error-contract.mjs", name: cause?.name ?? null,
      message: cause?.message ?? String(cause), code: cause?.code ?? null, stack: cause?.stack ?? null }],
    causes: [],
  } }));
  process.exitCode = 1;
})
  .finally(() => {
    spawnSync("schtasks.exe", ["/Delete", "/TN", config.taskName, "/F"],
      { windowsHide: true, stdio: "ignore", timeout: 15000 });
  });
`

/** The Task Scheduler service launches the installer outside the Host's kill-on-close Job. */
async function scheduleOutsideJob(updateDir: string, installer: string, sha256: string,
  installDir: string, electronExecutable: string): Promise<void> {
  const taskName = `HomegrowhHarnessUpdate-${randomUUID()}`
  const runtimeDir = join(updateDir, "apply-runtime")
  const sourceNodeDir = join(dirname(electronExecutable), "resources", "runtime", "bin", "node")
  await mkdir(runtimeDir, { recursive: true })
  await copyFile(join(sourceNodeDir, "node.exe"), join(runtimeDir, "node.exe"))
  // The helper survives the app replacement: retain the ONE canonical HHError
  // normalizer outside the installation directory before closing the Host.
  await copyFile(join(dirname(electronExecutable), "resources", "app", "package",
    "error_contract", "dist", "error.public.js"), join(runtimeDir, "error-contract.mjs"))
  for (const entry of await readdir(sourceNodeDir)) {
    if (/\.dll$/i.test(entry)) await copyFile(join(sourceNodeDir, entry), join(runtimeDir, entry))
  }
  const script = join(runtimeDir, "apply-update.cjs")
  const log = join(updateDir, "update.log")
  const executable = join(runtimeDir, "node.exe")
  await writeFile(script, APPLY_SCRIPT, "utf8")
  await writeFile(join(runtimeDir, "apply-update.json"), JSON.stringify({ installer, sha256, installDir, parentPid: process.pid,
    taskName, log }, null, 2), "utf8")
  // schtasks.exe limits /TR to 261 characters; script and configuration
  // live beside an updater-owned copy of the bundled Node runtime.
  const command = `"${executable}" "${script}"`
  if (command.length > 261) throw new Error("Update helper path exceeds Task Scheduler limit")
  const time = new Date(Date.now() + 5 * 60 * 1000)
  const start = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`
  // /IT is essential: without it the scheduled helper runs in a noninteractive
  // session and NSIS cannot display its installation progress window.
  await run("schtasks.exe", ["/Create", "/F", "/IT", "/TN", taskName, "/SC", "ONCE", "/ST", start,
    "/TR", command], { windowsHide: true, timeout: 30_000 })
  try {
    await run("schtasks.exe", ["/Run", "/TN", taskName], { windowsHide: true, timeout: 30_000 })
  } catch (cause) {
    await run("schtasks.exe", ["/Delete", "/TN", taskName, "/F"],
      { windowsHide: true, timeout: 15_000 }).catch(() => {})
    throw cause
  }
}

export function createDesktopUpdateOwner(deps: {
  normalizeError: NormalizeError
  window(): BrowserWindow | null
  version(): string
  executable(): string
  quit(): void
}) {
  const normalize_error = deps.normalizeError
  const currentVersion = deps.version()
  const installedDir = dirname(dirname(deps.executable()))
  const updateDir = resolve(process.env.LOCALAPPDATA ?? dirname(installedDir), "Homegrowh Harness", "updates")
  let state: DesktopUpdateStatus = { phase: "unavailable", currentVersion,
    message: "Chỉ hỗ trợ cập nhật từ bản Harness đã cài đặt." }
  let selected: Candidate | null = null
  let downloaded: { path: string; sha256: string } | null = null
  let busy = false
  const publish = (next: DesktopUpdateStatus): DesktopUpdateStatus => {
    state = next
    const webContents = deps.window()?.webContents
    if (webContents && !webContents.isDestroyed()) webContents.send("desktop:app-update-status", next)
    return next
  }
  const installed = async () => {
    try {
      return (await readFile(join(installedDir, ".homegrowh-managed-install"), "utf8")).trim() ===
        "HomegrowhHarness:NSIS:1"
    } catch (cause) {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
        return false
      throw normalize_error(cause, { source: "app_update", operation: "read_installation_marker",
        data: [{ path: join(installedDir, ".homegrowh-managed-install") }] })
    }
  }
  const check = async (): Promise<DesktopUpdateStatus> => {
    if (busy) return state
    if (state.phase === "ready") return state
    busy = true
    publish({ phase: "checking", currentVersion, message: "Đang kiểm tra GitHub Releases…" })
    try {
      if (!(await installed())) return publish({ phase: "unavailable", currentVersion,
        message: "Chỉ hỗ trợ cập nhật từ bản Harness đã cài đặt." })
      const raw: unknown = JSON.parse(await readSmall(new URL(UPDATE_API), normalize_error))
      if (!Array.isArray(raw)) throw new Error("GitHub Releases did not return a list")
      const versions = raw.map(item => candidateFromRelease(item, normalize_error))
        .filter((item): item is Candidate => item !== null)
        .filter(item => compareReleaseVersions(item.version, currentVersion) > 0)
        .sort((a, b) => compareReleaseVersions(b.version, a.version))
      selected = versions[0] ?? null
      downloaded = null
      return publish(selected ? { phase: "available", currentVersion,
        latestVersion: selected.version, message: `Đã có bản ${selected.version}.` } :
        { phase: "current", currentVersion, message: "Harness đang ở phiên bản mới nhất." })
    } catch (cause) {
      const underlying = normalize_error(cause, { source: "app_update", operation: "fetch_releases",
        data: [{ url: UPDATE_API }] })
      const error = updateError("check_updates", "dependency_error", "Unable to check GitHub releases",
        [{ current_version: currentVersion, release_endpoint: UPDATE_API }], [underlying])
      const reason = rateLimited(error) ? "rate_limit" : "request_error"
      return publish({ phase: "check_unavailable", currentVersion, reason, error,
        message: error.message })
    } finally { busy = false }
  }
  const download = async (): Promise<DesktopUpdateStatus> => {
    if (busy || !selected || state.phase !== "available") return state
    busy = true
    const candidate = selected, filename = candidate.installer.name
    const destination = join(updateDir, filename)
    const temporary = join(updateDir, `${filename}.${randomUUID()}.part`)
    let step = "prepare_download"
    publish({ phase: "downloading", currentVersion, latestVersion: candidate.version, progress: 0,
      message: "Đang tải bản cập nhật…" })
    try {
      await mkdir(updateDir, { recursive: true })
      step = "fetch_checksum"
      const checksumText = await readSmall(releaseAssetUrl(candidate.checksum.browser_download_url,
        candidate.version, filename + ".sha256", normalize_error), normalize_error, 4096)
      step = "validate_checksum"
      const expected = parseSetupChecksum(checksumText, filename)
      if (candidate.installer.digest && candidate.installer.digest !== `sha256:${expected}`)
        throw updateError("validate_checksum", "validation_error",
          "GitHub asset digest disagrees with release checksum", [{
            asset: filename, github_digest: candidate.installer.digest, expected_sha256: expected,
          }])
      step = "fetch_installer"
      const response = await openHttps(releaseAssetUrl(candidate.installer.browser_download_url,
        candidate.version, filename, normalize_error), normalize_error)
      const length = Number(response.headers["content-length"] ?? 0)
      if (length > MAX_SETUP_BYTES) { response.destroy(); throw updateError("fetch_installer", "validation_error",
        "Installer exceeds size limit", [{ response_bytes: length, max_bytes: MAX_SETUP_BYTES }]) }
      const hash = createHash("sha256")
      let size = 0, lastUpdate = 0
      const tracker = new Transform({ transform(chunk: Buffer, _encoding, done) {
        size += chunk.length
        if (size > MAX_SETUP_BYTES || size > candidate.installer.size) {
          done(new Error("Release installer exceeds declared size")); return
        }
        hash.update(chunk)
        const now = Date.now()
        if (now - lastUpdate > 300) {
          lastUpdate = now
          publish({ phase: "downloading", currentVersion, latestVersion: candidate.version,
            progress: Math.min(99, Math.floor(size / candidate.installer.size * 100)),
            message: "Đang tải bản cập nhật…" })
        }
        done(null, chunk)
      } })
      step = "stream_installer"
      await pipeline(response, tracker, createWriteStream(temporary, { flags: "wx" }))
      step = "verify_installer"
      publish({ phase: "verifying", currentVersion, latestVersion: candidate.version,
        progress: 100, message: "Đang xác minh SHA-256 và chuẩn bị bộ cài…" })
      const actualSha256 = hash.digest("hex")
      if (size !== candidate.installer.size || actualSha256 !== expected)
        throw updateError("verify_installer", "validation_error",
          "Release download checksum or size mismatch", [{ asset: filename,
            expected_size: candidate.installer.size, actual_size: size,
            expected_sha256: expected, actual_sha256: actualSha256 }])
      step = "publish_installer"
      await rm(destination, { force: true })
      await rename(temporary, destination)
      downloaded = { path: destination, sha256: expected }
      return publish({ phase: "ready", currentVersion, latestVersion: candidate.version,
        progress: 100, message: "Đã tải và xác minh SHA-256. Sẵn sàng cập nhật." })
    } catch (cause) {
      let cleanupFailure: HHError | null = null
      try { await rm(temporary, { force: true }) }
      catch (cleanup) {
        cleanupFailure = normalize_error(cleanup, { source: "app_update", operation: "cleanup_partial_download",
          data: [{ path: temporary }] })
      }
      const underlying = normalize_error(cause, { source: "app_update", operation: step,
        data: [{ asset: filename, target_version: candidate.version }] })
      const error = updateError("download_update", "dependency_error", "Unable to download and verify update",
        [{ step, current_version: currentVersion, target_version: candidate.version,
          asset: filename, expected_size: candidate.installer.size }],
        cleanupFailure === null ? [underlying] : [underlying, cleanupFailure])
      return publish({ phase: "error", currentVersion, latestVersion: candidate.version,
        error, message: error.message })
    } finally { busy = false }
  }
  const install = async (): Promise<DesktopUpdateStatus> => {
    if (busy || state.phase !== "ready" || !downloaded || !selected) return state
    busy = true
    let step = "validate_installation"
    try {
      if (!(await installed())) throw new Error("No verified managed installation")
      step = "verify_downloaded_installer"
      if ((await stat(downloaded.path)).size !== selected.installer.size ||
        await sha256File(downloaded.path) !== downloaded.sha256)
        throw updateError("verify_downloaded_installer", "validation_error",
          "Downloaded installer has changed", [{ path: downloaded.path,
            expected_size: selected.installer.size, expected_sha256: downloaded.sha256 }])
      step = "schedule_installer"
      await scheduleOutsideJob(updateDir, downloaded.path, downloaded.sha256, installedDir, deps.executable())
      const next = publish({ phase: "installing", currentVersion, latestVersion: selected.version,
        message: "Đang đóng Harness để chạy bộ cài cập nhật…" })
      deps.quit()
      return next
    } catch (cause) {
      const underlying = normalize_error(cause, { source: "app_update", operation: step,
        data: [{ target_version: selected.version, install_directory: installedDir }] })
      const error = updateError("install_update", "dependency_error", "Unable to start update installer",
        [{ step, target_version: selected.version, install_directory: installedDir }], [underlying])
      return publish({ phase: "error", currentVersion, latestVersion: selected.version,
        error, message: error.message })
    } finally { busy = false }
  }
  return { status: () => state, check, download, install }
}
