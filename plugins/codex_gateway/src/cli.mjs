import { randomBytes } from "node:crypto";
import { plugin } from "./index.mjs";
import { readLocalApiKey } from "./local_key.mjs";

if (process.argv.includes("--generate-key")) {
  console.log(randomBytes(32).toString("base64url"));
  process.exit(0);
}

// A user-scoped, DPAPI-protected key takes precedence over a stale shell
// environment variable. The same key is stored in HH's Credential Manager.
try {
  const savedKey = readLocalApiKey();
  if (savedKey !== null) process.env.CODEX_GATEWAY_API_KEY = savedKey;
} catch (error) {
  console.error("Codex gateway key could not be loaded:", error.message);
  process.exit(1);
}

const start = await plugin.invoke({ api: 1, input: {} });
if (start.error) {
  console.error("Codex gateway startup failed:", start.error.message);
  process.exitCode = 1;
} else {
  console.log("Codex gateway running:", start.value.endpoint);
  console.log("HH credential ID: codex-gateway/local");
  console.log("HH credential value: CODEX_GATEWAY_API_KEY (Bearer prefix optional)");
  if (!start.value.connected || process.argv.includes("--login")) {
    const login = await plugin.invoke({ api: 2, input: {} });
    if (login.error) {
      console.error("Codex OAuth initialization failed:", login.error.message);
    } else {
      console.log("Open this URL in a browser to connect Codex:");
      console.log(login.value.authorize_url);
    }
  } else {
    console.log("Codex OAuth account connected:", start.value.account_id);
  }
  let exiting = false;
  const close = async () => {
    if (exiting) return;
    exiting = true;
    await plugin.invoke({ api: 4, input: {} });
    process.exit(0);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
