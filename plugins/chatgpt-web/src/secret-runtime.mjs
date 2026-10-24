import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installedExecutable } from "../../../scripts/runtime-install.mjs";

export const TUNNEL_SECRET_ID = "hh/chatgpt_web";
const unified = installedExecutable("homegrowth_harness.exe");

// The canonical lib/secrets executable protocol. It deliberately has no
// plaintext 'get' operation, so no API key ever appears in a response.
export function nativeSecret(operation, { value, path } = {}) {
  if (!["set", "exists", "materialize"].includes(operation))
    throw Error("Unsupported secret operation");
  const binary = unified;
  if (!existsSync(binary)) throw Error("Native lib/secrets executable is missing. Build Homegrowh Harness first.");
  const input = { operation, signature: TUNNEL_SECRET_ID,
    ...(operation === "set" ? { value } : {}),
    ...(operation === "materialize" ? { path } : {}) };
  return new Promise((done, fail) => {
    const child = spawn(binary, ["--", "credential"], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    let stdout = "";
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 32768) child.kill();
    });
    // Don't echo diagnostics from the secret process to the UI or logs.
    child.stderr.resume();
    child.once("error", fail);
    child.once("close", code => {
      try {
        const output = JSON.parse(stdout);
        if (code !== 0 || output?.error?.type !== "success")
          throw Error("Native lib/secrets operation failed: " + operation);
        done(output.value);
      } catch { fail(Error("Native lib/secrets operation failed: " + operation)); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export async function withTunnelSecretFile(work) {
  const dir = await mkdtemp(join(tmpdir(), "hh-web-tunnel-"));
  const path = join(dir, "one-shot-key");
  try {
    await nativeSecret("materialize", { path });
    return await work(path);
  } finally {
    await rm(dir, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
  }
}
