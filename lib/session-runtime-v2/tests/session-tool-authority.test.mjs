import test from "node:test"
import assert from "node:assert/strict"
import * as commands from "../dist/commands.js"

const nativeConfig = () => ({
  model: {
    id: "model-id", url: "http://127.0.0.1/v1/responses",
    credential_signature: "credential", provider_id: "openai",
    protocol_id: "openai_responses", transport_id: "http_sse",
  },
  protocol: { registry_path: "C:\\models\\protocol.json" },
  conversation: { history: [], current: { messages: [] }, compaction_prompt: "compact" },
  tools: { definitions: [], result_timeout_ms: 1000 },
  context: { limit_tokens: 1000, compact_threshold_tokens: 900 },
  runtime: {
    runtime_path: "C:\\configs\\runtimev2.toml",
    session_timeout_ms: 1000,
    tool_executor: { endpoint: "\\\\.\\pipe\\hh-session-tool-test", address: "tool.execution" },
  },
})

test("native session requires Chat-owned IPC executor and rejects injected tool permission policy", () => {
  const config = nativeConfig()
  assert.equal(commands.registerSession(1n, config).error, null)
  for (const field of ["workspace_path", "network_access", "host_loopback", "workspace_read_only",
    "filesystem_permissions", "write_paths"]) {
    const modified = nativeConfig()
    modified.runtime[field] = field === "workspace_path" ? "C:\\project"
      : field === "network_access" ? "internet_client"
      : field === "filesystem_permissions" || field === "write_paths" ? [] : true
    const reply = commands.registerSession(1n, modified)
    assert.equal(reply.error?.type, "validation_error", field)
  }
  const missing = nativeConfig()
  delete missing.runtime.tool_executor
  assert.equal(commands.registerSession(1n, missing).error?.type, "validation_error")
})

test("Session exposes no native permission-grant opcodes", () => {
  assert.equal("grantSandboxWrite" in commands, false)
  assert.equal("grantTerminalUnsandboxed" in commands, false)
})
