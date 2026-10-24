import { parentPort } from "node:worker_threads";
import { collectSetupStatus } from "./setup-panel.mjs";

collectSetupStatus().then(
  value => parentPort?.postMessage({ ok: true, value }),
  () => parentPort?.postMessage({ ok: false }),
).finally(() => parentPort?.close());
