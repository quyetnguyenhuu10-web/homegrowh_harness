import assert from "node:assert/strict"
import { test } from "node:test"
import { isRequest } from "../dist/protocol.public.js"

test("Composer sends permission intentions to Chat Workspace backend without client-side policy", () => {
  const base = { method: "set_permission", conversationId: "conversation-1" }
  for (const item of [
    { field: "access", value: "none" },
    { field: "access", value: "internet_client" },
    { field: "filesystem_mode", value: "workspace_rw_deny" },
    { field: "filesystem_mode", value: "workspace_ro_ask" },
    { field: "host_loopback", value: false },
    { field: "host_loopback", value: true },
  ]) assert.equal(isRequest({ ...base, ...item }), true, JSON.stringify(item))
  for (const item of [
    { field: "access", value: "" },
    { field: "access", value: true },
    { field: "filesystem_mode", value: "unknown" },
    { field: "filesystem_mode", value: false },
    { field: "host_loopback", value: "yes" },
    { field: "root", value: "none" },
  ]) assert.equal(isRequest({ ...base, ...item }), false, JSON.stringify(item))
  assert.equal(isRequest({ ...base, field: "access", value: "none", conversationId: "" }), false)
})
