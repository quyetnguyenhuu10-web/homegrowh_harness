import { createCosGateway } from "./cos-responses.mjs";
import { COS_NATIVE_PORT } from "./mcp-stdio.mjs";
import { waitForCosDelivery } from "./cos-session.mjs";

const portOption = process.argv.find(arg => arg.startsWith("--port="));
const nativeMcp = process.argv.includes("--native-mcp");
const sessionOption = process.argv.find(arg => arg.startsWith("--cos-session-id="));
const inputOption = process.argv.find(arg => arg.startsWith("--cos-input-id="));
if (sessionOption && inputOption) throw new Error("Choose either --cos-session-id or --cos-input-id, not both");
const sessionId = inputOption
  ? await waitForCosDelivery(inputOption.slice("--cos-input-id=".length))
  : sessionOption?.slice("--cos-session-id=".length);
const port = portOption ? Number(portOption.slice(7)) : nativeMcp ? COS_NATIVE_PORT : 20131;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid COS gateway port");

const gateway = createCosGateway({ port, nativeMcp, sessionId });
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await gateway.stop();
}
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });

const started = await gateway.start();
console.log(nativeMcp ? "Chat On Steroids native MCP Responses provider:" : "Chat On Steroids experimental Responses provider:", started.endpoint);
console.log("Model:", started.model);
if (nativeMcp) console.log("COS conversation routing:", sessionId ?? "persistent per Harness conversation (rotate only on compaction)");
console.log(nativeMcp ? "Native MCP calls: ChatGPT -> connected Homegrowh Harness MCP -> Session V2 tool loop."
  : "Legacy HH_CALL text directives are executed ONLY by the normal Harness Session V2 tool loop.");
