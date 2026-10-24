import { plugin } from "./index.mjs";

const started = await plugin.invoke({ api: 1, input: {} });
if (started.error) {
  console.error("ChatGPT gateway failed:", started.error.message);
  process.exitCode = 1;
} else {
  console.log("ChatGPT Responses gateway:", started.value.endpoint);
  console.log("Local credential signature: chatgpt/local");
  if (!started.value.connected || process.argv.includes("--login")) {
    const login = await plugin.invoke({ api: 2, input: {} });
    if (login.error) console.error("Sign in failed:", login.error.message);
    else { console.log("Sign in with ChatGPT in your browser:"); console.log(login.value.authorize_url); }
  } else console.log("ChatGPT connected:", started.value.email || "account authorized");
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await plugin.invoke({ api: 4, input: {} });
    process.exit(0);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
