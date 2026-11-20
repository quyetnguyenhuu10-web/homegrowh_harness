import { expect, test } from "bun:test"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { sessionConfigEvent } from "../../../backend/src/backend/session_config.js"

const root = resolve(import.meta.dir, "../../..")
const config = () => ({
  model: { id: "fixture", url: "https://example.test/v1/responses", credential_signature: "opaque-signature", reasoning_effort: "high" },
  conversation: { history: [{ role: "assistant", content: "prior answer" }],
    current: { messages: [{ role: "user", content: "new question" }] }, context_prompt: "trusted" },
  runtime: { workspace_path: "D:/repo", network_access: "none", host_loopback: false,
    filesystem_permissions: [{ path: "D:/readonly", access: "read_only" }] },
  tools: { definitions: [] }, context: { limit_tokens: 128000n },
  mcp_endpoint: "\\\\\\\\.\\\\pipe\\\\fixture", terminal_delta_endpoint: "hub:fixture",
})

test("config event owns an isolated final per-Send snapshot and correlation", () => {
  const native = config()
  const event = sessionConfigEvent("owner", "send", native, 3n, 4n)
  expect(event).toMatchObject({ kind: "event", source: "chat_workspace", type: "session_config",
    sequence: 3n, timestamp_ms: 4n, references: [
      { type: "conversation_id", value: "owner" }, { type: "desktop_run_id", value: "send" },
      { type: "input_id", value: "send" }], data: { version: 1, config: native } })
  native.runtime.network_access = "changed"
  expect(event.data).toMatchObject({ config: { runtime: { network_access: "none" } } })
})

test("config diagnostics redact secret fields, HTTP authentication and URL credentials without changing native", () => {
  const native = { ...config(), model: { ...config().model,
    url: "https://user:pass@example.test/v1/responses?api_key=private&keep=yes&token=private",
    api_key: "private", access_token: "private" },
    headers: { Authorization: "Bearer private", "X-Api-Key": "private", "Content-Type": "application/json" } }
  const before = structuredClone(native)
  const event = sessionConfigEvent("owner", "send", native, 1)
  const text = JSON.stringify(event, (_key, value: unknown) => typeof value === "bigint" ? String(value) : value)
  expect(text).not.toContain("private")
  expect(text).not.toContain("user:pass")
  expect(text).toContain("opaque-signature")
  expect(text).toContain("keep=yes")
  expect(text).toContain("[REDACTED]")
  expect(native).toEqual(before)
})

test("one config row is durable before EOF and never becomes a model history message", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-session-config-"))
  try {
    const store = createConversationStore()
    const target = { directory, file: "conversation.db", protocol_registry_path: join(root, "configs/model_protocol.json") }
    const event = sessionConfigEvent("owner", "send", config(), 1, 2)
    const input = { ...target, delivery_id: JSON.stringify(["session_config", "owner", "send"]), event }
    expect(await store.invoke("append_delivery", input)).toMatchObject({ error: null, value: { stored: true, duplicate: false } })
    expect(await store.invoke("append_delivery", input)).toMatchObject({ error: null, value: { stored: true, duplicate: true } })
    const read = await createConversationStore().invoke("read_all", target)
    expect(read.error).toBeNull()
    expect(read.value).toEqual([{ ...event, sequence: 1n, timestamp_ms: 2n, row_position: 1n }])
    expect(await store.invoke("read_normalized_history_all", target)).toMatchObject({ error: null, value: { messages: [] } })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Backend awaits config receipt directly, without adding it to the Session EOF event batch", async () => {
  const source = await readFile(join(root, "backend/src/backend/host.send.support_public.ts"), "utf8")
  const start = source.indexOf("on_session_config: async nativeConfig => {")
  expect(start).toBeGreaterThan(-1)
  const callback = source.slice(start, source.indexOf("filesystem_mode: mode", start))
  expect(callback).toContain('await invoke(database, "append_delivery"')
  expect(callback).toContain("receipt.stored !== true")
  expect(callback).not.toContain("acceptEvents(")
  expect(callback).not.toContain("buffer.push(")
})
