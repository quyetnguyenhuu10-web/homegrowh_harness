import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DATA_DIR } from "./config.mjs";
import { readLocalApiKey, writeLocalApiKey } from "./local_key.mjs";
import { installedExecutable } from "../../../scripts/runtime-install.mjs";

const SIGNATURE = "codex-gateway/local";
const CREDENTIAL_EXE = installedExecutable("homegrowth_harness.exe");

export async function storeHarnessCredential(apiKey) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(CREDENTIAL_EXE, ["--", "credential"], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        const packet = JSON.parse(stdout);
        if (code !== 0 || packet.error?.type !== "success" || packet.value !== true) {
          throw new Error("Windows credential store rejected codex-gateway/local: "
            + (packet.error?.message || "unknown failure"));
        }
        resolveDone();
      } catch (error) {
        reject(new Error(error.message + (stderr ? " (see credential executable stderr)" : "")));
      }
    });
    // The API key stays in memory and process stdin, not command-line flags.
    child.stdin.end(JSON.stringify({ operation: "set", signature: SIGNATURE, value: apiKey }));
  });
}

export async function ensureLocalCredential() {
  const directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR;
  const existing = readLocalApiKey(directory);
  if (existing) return { created: false, credential_id: SIGNATURE };
  const apiKey = randomBytes(32).toString("base64url");
  await writeLocalApiKey(apiKey, directory);
  await storeHarnessCredential(apiKey);
  if (readLocalApiKey(directory) !== apiKey)
    throw new Error("Local gateway credential round-trip failed");
  return { created: true, credential_id: SIGNATURE };
}

async function rotate() {
  const directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR;
  const previous = join(directory, "oauth.enc.json");
  if (existsSync(previous)) {
    const archived = join(directory, "oauth.enc.json.backup-" + Date.now() + ".json");
    await rename(previous, archived);
    console.log("Previous encrypted OAuth credentials backed up:", archived);
  }

  const apiKey = randomBytes(32).toString("base64url");
  await writeLocalApiKey(apiKey, directory);
  await storeHarnessCredential(apiKey);
  // Verify that a new process will obtain the exact same secret.
  if (readLocalApiKey(directory) !== apiKey) {
    throw new Error("DPAPI round-trip verification failed");
  }
  console.log("Codex gateway local key generated (256 bits); stored in Windows DPAPI.");
  console.log("Harness credential synchronized:", SIGNATURE);
  console.log("No API key was printed or passed in command-line arguments.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  && process.argv.includes("--rotate")) {
  rotate().catch((error) => {
    console.error("Codex gateway key rotation failed:", error.message);
    process.exitCode = 1;
  });
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  && process.argv.includes("--ensure")) {
  ensureLocalCredential().then(result =>
    console.log(result.created ? "Created Codex local credential" : "Codex local credential reused"))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.error("Usage: node plugins/codex_gateway/src/setup-local-key.mjs --ensure|--rotate");
  process.exitCode = 2;
}
