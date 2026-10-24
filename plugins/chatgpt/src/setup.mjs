import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readLocalKey, writeLocalKey } from "./local-key.mjs";
import { installedExecutable } from "../../../scripts/runtime-install.mjs";

const executable = installedExecutable("homegrowth_harness.exe");
const SIGNATURE = "chatgpt/local";

function syncCredential(value) {
  return new Promise((resolveResult, reject) => {
    if (!existsSync(executable)) return reject(new Error("Homegrowth credential executable was not found: " + executable));
    const child = spawn(executable, ["--", "credential"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.resume(); // never echo a secret-containing subprocess diagnostic
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        const result = JSON.parse(output);
        if (code !== 0 || result?.value !== true || result?.error?.type !== "success") throw new Error("Harness credential backend rejected " + SIGNATURE);
        resolveResult();
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ operation: "set", signature: SIGNATURE, value }));
  });
}

export async function setupLocalKey() {
  // Repeatable: never rotate a working key or invalidate OAuth just because setup ran twice.
  const key = readLocalKey() ?? randomBytes(32).toString("base64url");
  await writeLocalKey(key);
  if (readLocalKey() !== key) throw new Error("ChatGPT local key DPAPI roundtrip failed");
  await syncCredential(key);
  return SIGNATURE;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  setupLocalKey().then(signature => console.log("ChatGPT local credential securely synchronized:", signature),
    error => { console.error("ChatGPT setup failed:", error.message); process.exitCode = 1; });
}
