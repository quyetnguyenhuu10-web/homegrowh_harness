import { parentPort } from "node:worker_threads";
import { readCodexUsage } from "./usage.mjs";
readCodexUsage().then(
  value => parentPort.postMessage({ value, error: null }),
  error => parentPort.postMessage({ value: null, error }),
).finally(() => parentPort.close());
