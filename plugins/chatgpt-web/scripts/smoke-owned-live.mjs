// Live, non-mocked browser transport check. Requires a paired Chrome extension.
// Sends a harmless prompt; never prints credentials or the full journal.
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readProxyKey } from "../src/credential.mjs";

const key = readProxyKey();
if (!key) throw Error("Local provider credential is not configured");
const conversationId = `hh_owned_smoke_${randomUUID().replaceAll("-", "")}`;
const body = {
  model: "chatgpt-web-cos/native-mcp", stream: true, tools: [],
  input: [{ role: "user", content:
    "Homegrowh Web Bridge connectivity test. Do not use tools. " +
    "Reply with exactly these three lines, with no Markdown or explanation:\n" +
    "BRIDGE_OK\nTiếng Việt: bảo toàn dữ liệu ✅\nEND_BRIDGE_OK" }],
};
const origin = "http://127.0.0.1:20132";
const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
const controller = new AbortController();
let collected = "", carried = "", events = 0, deltas = 0, completed = 0, maxDelta = 0;
let completion = null, firstDeltaAt = null, failure = null;
const startedAt = Date.now();
function consumeFrame(frame) {
  if (!frame.trim()) return;
  const data = frame.split(/\r?\n/).filter(line => line.startsWith("data: "))
    .map(line => line.slice(6)).join("\n");
  if (!data) return;
  const value = JSON.parse(data);
  events++;
  if (value.type === "response.output_text.delta") {
    collected += value.delta;
    deltas++;
    maxDelta = Math.max(maxDelta, [...value.delta].length);
    firstDeltaAt ??= Date.now();
  }
  if (value.type === "response.completed") { completed++; completion = value.response; }
  if (value.type === "response.failed" || value.type === "error") {
    failure = value.response?.error?.message ?? value.error?.message ?? JSON.stringify(value).slice(0, 300);
  }
}
try {
  const models = await fetch(`${origin}/v1/models`, { headers, signal: controller.signal });
  if (!models.ok) throw Error(`Authenticated model discovery returned ${models.status}`);
  console.log("Provider authenticated and model discovery passed.");
  console.log(`Submitting live smoke test with conversation ID: ${conversationId}`);
  const response = await fetch(`${origin}/v1/responses?hh_conversation_id=${conversationId}`, {
    method: "POST", headers, body: JSON.stringify(body), signal: controller.signal,
  });
  if (!response.ok) throw Error(`Provider HTTP ${response.status}: ${(await response.text()).slice(0,800)}`);
  console.log(`Provider accepted SSE: HTTP ${response.status}`);
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    carried += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = carried.indexOf("\n\n")) !== -1) {
      const frame = carried.slice(0, index); carried = carried.slice(index + 2);
      consumeFrame(frame);
    }
  }
  carried += decoder.decode();
  if (carried.trim()) consumeFrame(carried);
  if (completed !== 1) throw Error(`Response did not complete. SSE events=${events}, deltas=${deltas}, failure=${failure ?? "missing terminal event"}`);
  const finalText = (completion?.output ?? []).filter(x => x.type === "message")
    .flatMap(x => x.content ?? []).map(x => x.text ?? "").join("\n\n");
  const files = join(homedir(), ".homegrowh", "chatgpt-web");
  const sessions = JSON.parse(await readFile(join(files, "owned-native-sessions.json"), "utf8"));
  const sessionId = sessions.sessions?.[conversationId]?.active;
  const journal = JSON.parse(await readFile(join(files, "owned-control.json"), "utf8"));
  const delivered = journal.tasks.filter(t => t.sessionId === sessionId).at(-1);
  const digest = createHash("sha256").update(collected).digest("hex");
  const journalMatches = !!delivered && delivered.finalText === collected && delivered.sha256 === digest;
  const sseMatches = collected === finalText;
  console.log(JSON.stringify({
    completed, events, deltas, maxDeltaCodepoints: maxDelta,
    elapsedMs: Date.now()-startedAt, firstDeltaMs: firstDeltaAt === null ? null : firstDeltaAt-startedAt,
    textChars: collected.length, sha256: digest,
    sseMatchesCompletion: sseMatches, sseMatchesJournal: journalMatches,
    deliveryState: delivered?.state, journalRevision: delivered?.revision,
    preview: collected.slice(0, 350),
  }, null, 2));
  if (completed !== 1 || !deltas || !sseMatches || !journalMatches || delivered?.state !== "completed")
    process.exitCode = 1;
} catch (error) {
  console.error("LIVE SMOKE FAILED:", error.message);
  process.exitCode = 1;
}
