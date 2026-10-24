import { Worker } from "node:worker_threads";

/** Only nonsecret status flags cross into the Electron Host. */
export function setupStatus() {
  return new Promise((done, fail) => {
    const worker = new Worker(new URL("./setup-status.worker.mjs", import.meta.url));
    let settled = false;
    worker.once("message", payload => {
      settled = true;
      if (payload?.ok) done(payload.value);
      else fail(Error("Không thể kiểm tra trạng thái Codex Gateway."));
    });
    worker.once("error", cause => { if (!settled) { settled = true; fail(cause); } });
    worker.once("exit", code => {
      if (!settled) { settled = true; fail(Error(`Codex status worker exited (${code})`)); }
    });
  });
}
