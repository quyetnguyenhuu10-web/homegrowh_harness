import { homedir } from "node:os";
import { join } from "node:path";
import { OwnedWebControl, ownedExtensionToken } from "./owned-control.mjs";
import { createOwnedMcpHttp } from "./owned-mcp-http.mjs";
import { readProxyKey } from "./credential.mjs";
import { CosConversations } from "./cos-conversations.mjs";
import { CosResponses, createCosGateway } from "./cos-responses.mjs";
import { COS_NATIVE_PORT } from "./mcp-stdio.mjs";

// New browser owner is entirely independent of COS; Session V2, the Responses
// tool loop and its MCP tunnel retain their existing standard endpoint.
const alternate = process.argv.includes("--alternate");
function portArgument(flag, fallback) {
  const input = process.argv.find(x => x.startsWith(`--${flag}=`));
  const value = input ? Number(input.slice(flag.length + 3)) : fallback;
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error(`Invalid --${flag}: expected a TCP port from 1 to 65535`);
  return value;
}
const port = portArgument("port", alternate ? 20136 : COS_NATIVE_PORT);
const controlPort = portArgument("control-port", alternate ? 20137 : 20133);
const mcpPort = portArgument("mcp-port", alternate ? 20138 : 20135);
if (new Set([port, controlPort, mcpPort]).size !== 3)
  throw new Error("Responses, Control API, and MCP must use distinct ports");
const stateHome = join(homedir(), ".homegrowh", "chatgpt-web");
// The alternate instance must not write the live instance's delivery journal,
// conversation mapping, or pending browser tool barriers.
const alternateStateSuffix = controlPort === 20133 ? "" : `-${controlPort}`;
const token = await ownedExtensionToken();
const mcpToken = await ownedExtensionToken(join(stateHome, `owned-mcp-token${alternateStateSuffix}`));
const proxyKey = readProxyKey();
if (!proxyKey) throw new Error("Run the existing ChatGPT provider credential setup first");
const owned = new OwnedWebControl({ token, port: controlPort,
  path: join(stateHome, `owned-control${alternateStateSuffix}.json`) });
const conversations = new CosConversations({
  path: join(stateHome, `owned-native-sessions${alternateStateSuffix}.json`) });
const model = new CosResponses({ cos: owned, pollMs: 250 });
let gateway;
let mcp;
try {
  const control = await owned.start();
  gateway = createCosGateway({ port, nativeMcp: true, cos: model,
    conversationStore: conversations, bufferFinalText: false, toolOrderBarrier: true,
    ownedBrowser: true,
    // The extension publishes only explicitly completed, immutable assistant
    // messages. Emit each one as a SINGLE full SSE output_text.delta (no
    // character pacing). ToolRelay still owns FIFO/backpressure and only the
    // native final_answer ends the Responses stream.
    deltaIntervalMs: 0 });
  const provider = await gateway.start();
  mcp = createOwnedMcpHttp({ port: mcpPort, token: mcpToken, proxyKey, providerPort: port });
  await mcp.start();
  console.log("Homegrowh-owned ChatGPT Web provider:", provider.endpoint);
  console.log("Homegrowh-owned browser Control API:", control.endpoint);
  console.log("Extension directory: plugins/chatgpt-web/extension");
  console.log("Pairing token file: ~/.homegrowh/chatgpt-web/extension-token (not printed)");
  console.log("MCP is a tool-call transport only; Session V2 continues to own execution.");
  console.log(`Own MCP Streamable HTTP: 127.0.0.1:${mcpPort} (public HTTPS proxy required)`);
  console.log(`MCP URL secret file: ~/.homegrowh/chatgpt-web/owned-mcp-token${alternateStateSuffix} (not printed)`);
} catch (error) {
  await mcp?.stop();
  await gateway?.stop();
  await owned.stop();
  throw error;
}
let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  await gateway.stop();
  await mcp.stop();
  await owned.stop();
}
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });
