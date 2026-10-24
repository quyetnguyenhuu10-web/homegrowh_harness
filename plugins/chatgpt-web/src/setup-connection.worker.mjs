import { parentPort, workerData } from "node:worker_threads";
import { connectSetup, disconnectSetup } from "./setup-connection.mjs";

const action = workerData?.action;
const run = action === "connect" ? () => connectSetup(workerData.input) :
  action === "disconnect" ? disconnectSetup :
  () => Promise.reject(Error("Unsupported tunnel worker action"));
run().then(
  value => parentPort?.postMessage({ ok: true, value }),
  cause => parentPort?.postMessage({
    ok: false,
    message: cause instanceof Error ? cause.message : "Tunnel operation failed",
  }),
).finally(() => parentPort?.close());
