import { parentPort, workerData } from "node:worker_threads";
import { ensureLocalCredential } from "./setup-local-key.mjs";
import { readLocalApiKey } from "./local_key.mjs";
import { testCodexResponse } from "./setup-service.mjs";

// DPAPI CLI, credential creation and the first API-key read never block the
// Host's JavaScript event loop. The key-read operation is internal to Host:
// neither the UI nor status IPC receives its value.
const work = () => {
  switch (workerData?.action) {
    case "ensure-key": return ensureLocalCredential();
    case "local-key": return readLocalApiKey();
    case "test": return testCodexResponse();
    default: throw Error("Unsupported Codex setup action");
  }
};
Promise.resolve().then(work).then(
  value => parentPort?.postMessage({ ok: true, value }),
  cause => parentPort?.postMessage({
    ok: false,
    message: cause instanceof Error ? cause.message : "Codex setup action failed",
  }),
).finally(() => parentPort?.close());
