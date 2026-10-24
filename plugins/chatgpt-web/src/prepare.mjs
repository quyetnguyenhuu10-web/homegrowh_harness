import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HOME, ENGINE_SOURCE, ENGINE_VERSION } from "./config.mjs";
import { setupCredential } from "./credential.mjs";

// Reproducible upstream release. No `codex-chatgpt-web setup` is ever invoked:
// that command would change the user's Codex configuration.
export const PINNED_COMMIT = "cdfceafd51df9ab6f19818c145eac5a99c593a3d";
export const ENGINE_PATH = join(DEFAULT_HOME, "engine");
export const PROFILE_PATH = join(DEFAULT_HOME, "browser-profile");

function run(exe, argv, { cwd, env = process.env, stdio = "inherit" } = {}) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(exe, argv, { cwd, env, stdio, windowsHide: stdio !== "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => code === 0 ? resolveDone() : reject(new Error(
      `${exe} failed (${code === null ? `signal ${signal}` : `exit ${code}`})`,
    )));
  });
}
function capture(exe, argv, options = {}) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(exe, argv, { ...options, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolveDone(stdout.trim())
      : reject(new Error(`${exe} failed (exit ${code}): ${stderr.slice(0, 250)}`)));
  });
}
export function runtime() {
  const localBun = join(DEFAULT_HOME, "local-runtime", "node_modules", "bun", "bin", "bun.exe");
  const bun = process.env.HH_CHATGPT_WEB_BUN?.trim() || (existsSync(localBun) ? localBun : "bun");
  return { bun, env: { ...process.env, CODEX_CHATGPT_WEB_HOME: PROFILE_PATH } };
}

export async function verifySource() {
  if (!existsSync(join(ENGINE_PATH, "package.json"))) {
    throw new Error("ChatGPT Web engine not installed. Run: node plugins/chatgpt-web/src/prepare.mjs install");
  }
  const sha = await capture("git", ["rev-parse", "HEAD"], { cwd: ENGINE_PATH });
  if (sha !== PINNED_COMMIT) throw new Error("ChatGPT Web engine version mismatch; refusing unverified upstream source");
}

/** Read-only preflight: never terminate a Chrome session that may contain an active login. */
export function activeLoginChromePids() {
  if (process.platform !== "win32") return [];
  const profile = join(PROFILE_PATH, "browser", "login-profile");
  const script = "$ErrorActionPreference='Stop'; "
    + "$profile=$env:HH_CHATGPT_WEB_LOGIN_PROFILE; "
    + "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" "
    + "| Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($profile,[StringComparison]::OrdinalIgnoreCase) -ge 0 "
    + "-and $_.CommandLine -notmatch '--type=' } "
    + "| ForEach-Object { $_.ProcessId }";
  const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, HH_CHATGPT_WEB_LOGIN_PROFILE: profile },
    encoding: "utf8", windowsHide: true,
  });
  return result.trim().split(/\s+/).filter(value => /^\d+$/.test(value));
}

async function ensureBun() {
  const { bun } = runtime();
  const version = await capture(bun, ["--version"]);
  const [major, minor] = version.split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 4)) {
    throw new Error(`codex-chatgpt-web ${ENGINE_VERSION} requires Bun 1.4+; found ${version}. Set HH_CHATGPT_WEB_BUN to Bun 1.4+`);
  }
  return bun;
}

async function initializeIsolatedProfile(bun) {
  await mkdir(PROFILE_PATH, { recursive: true });
  const code = `import {defaultConfig,saveConfig,getConfigPath} from './src/config.ts';import {existsSync} from 'node:fs';if(!existsSync(getConfigPath())){const config=defaultConfig('browser-only');config.mode='browser-only';config.browserHost='managed-chrome';config.port=17841;saveConfig(config);}`;
  const { env } = runtime();
  await run(bun, ["-e", code], { cwd: ENGINE_PATH, env });
}

export async function prepareEngine() {
  const signature = await setupCredential();
  const bun = await ensureBun();
  await mkdir(DEFAULT_HOME, { recursive: true });
  if (!existsSync(ENGINE_PATH)) {
    await run("git", ["clone", "--depth", "1", "--branch", ENGINE_VERSION, ENGINE_SOURCE, ENGINE_PATH]);
  }
  await verifySource();
  await run(bun, ["install", "--frozen-lockfile"], { cwd: ENGINE_PATH });
  await initializeIsolatedProfile(bun);
  return { signature, engine: ENGINE_PATH, profile: PROFILE_PATH };
}

export async function login() {
  await verifySource();
  const bun = await ensureBun();
  const owners = activeLoginChromePids();
  if (owners.length) {
    throw new Error(
      `Dedicated ChatGPT Web Chrome login is already running (PID: ${owners.join(", ")}). `
      + "Finish signing in in THAT Chrome window, then close the entire dedicated Chrome instance "
      + "so the existing login command can capture storage-state.json. Do not start a second login.",
    );
  }
  const { env } = runtime();
  await run(bun, ["src/cli.ts", "login", "--home", PROFILE_PATH], { cwd: ENGINE_PATH, env });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  (async () => {
    if (action === "install") {
      const details = await prepareEngine();
      console.log("Isolated ChatGPT Web engine prepared (does NOT alter Codex settings):", details.engine);
      console.log("Local credential:", details.signature);
      console.log("Next: node plugins/chatgpt-web/src/prepare.mjs login");
    } else if (action === "login") {
      await login();
      console.log("ChatGPT Web browser login completed in isolated profile.");
    } else if (action === "credential") {
      console.log("Local credential:", await setupCredential());
    } else throw new Error("Usage: prepare.mjs install | login | credential");
  })().catch(error => { console.error("ChatGPT Web setup failed:", error.message); process.exitCode = 1; });
}
