import { Worker } from "node:worker_threads";

export function runCodexSetupAction(action) {
  if (!["ensure-key", "local-key", "test"].includes(action))
    return Promise.reject(Error("Unsupported Codex setup action"));
  return new Promise((done, fail) => {
    const worker = new Worker(new URL("./setup-action.worker.mjs", import.meta.url), {
      workerData: { action },
    });
    let settled = false;
    worker.once("message", payload => {
      settled = true;
      if (payload?.ok) done(payload.value);
      else fail(Error(payload?.message || "Codex setup action failed"));
    });
    worker.once("error", cause => { if (!settled) { settled = true; fail(cause); } });
    worker.once("exit", code => {
      if (!settled) { settled = true; fail(Error(`Codex action worker exited (${code})`)); }
    });
  });
}
