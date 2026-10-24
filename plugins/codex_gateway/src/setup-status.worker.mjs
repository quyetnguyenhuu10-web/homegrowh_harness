import { parentPort } from "node:worker_threads";
import { readLocalApiKey } from "./local_key.mjs";
import { probeCodexGateway, readCodexAuthState } from "./setup-service.mjs";

// DPAPI PowerShell and scryptSync are intentionally off the Electron Host
// thread. Decrypt once, reuse the value only inside this ephemeral worker.
async function collect() {
  let key;
  try { key = readLocalApiKey(); }
  catch {
    return { hasKey: false, authenticated: false, authKnown: false,
      running: false, verified: false, reason: "Không đọc được khóa Codex lưu bằng DPAPI." };
  }
  const [auth, service] = await Promise.all([
    readCodexAuthState({ key }), probeCodexGateway({ key }),
  ]);
  return { ...auth, ...service };
}

collect().then(
  value => parentPort?.postMessage({ ok: true, value }),
  () => parentPort?.postMessage({ ok: false }),
).finally(() => parentPort?.close());
