import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeHost, sessionRuntimeProtocolVersion } from "../../lib/session-runtime-v2/dist/runtime/host.js";

const format = value => JSON.stringify(value, (_key, part) =>
  typeof part === "bigint" ? part.toString() : part);

/** Require a real native-ready frame before accepting an executable for release.
 * A file-existence check and an Electron window smoke do not prove compatibility.
 * This runs only the Session role with an ephemeral pipe, and closes it.
 */
export async function verifyNativeSessionRuntime(executable) {
  const path = resolve(executable);
  const host = new RuntimeHost();
  const opened = await host.openRuntime({ path, arguments: ["--", "session_runtime_v2"] });
  if (opened.error !== null)
    throw new Error(`Native Session handshake failed (${path}): ${format(opened.error)}`);
  let result;
  let failure;
  let receivedReady = false;
  try {
    const ready = await host.receiveRuntime(opened.value.runtime_id);
    if (ready.error !== null || ready.value?.kind !== "ready"
      || ready.value.protocol_version !== sessionRuntimeProtocolVersion)
      throw new Error(`Native Session returned an incompatible ready frame (${path}): `
        + format({ error: ready.error, protocol_version: ready.value?.protocol_version ?? null }));
    result = { executable: path, protocol_version: ready.value.protocol_version };
    receivedReady = true;
  } catch (cause) {
    failure = cause;
  }
  const closed = await host.closeRuntime(opened.value.runtime_id);
  if (closed.error !== null)
    throw new Error(`Native Session failed to close (${path}): ${format(closed.error)}`);
  if (!receivedReady) throw failure;
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const executable = process.argv[2];
  if (!executable) throw new Error("Usage: node native-protocol-smoke.mjs <native executable>");
  verifyNativeSessionRuntime(executable)
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
