import { createChatSendOwner } from "../../../package/chat-client/src/send.public.js"
import { error as desktopError } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { createUiSendOwner } from "../../../package/chat-workspace/src/ui/send_owner.js"
import type { ChatInput } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

function storage() {
  const entries = new Map<string, string>()
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
    raw: entries,
  }
}
const img = { id: "a".repeat(64), mime: "image/png", size: 31 }
const send = (conversationId = "repo-a"): ChatInput & { conversationId: string } => ({
  type: "send", id: "send-1", conversationId, text: "Please inspect",
  items: { model_id: "image" }, images: [img],
  mcpMentions: [{ serverId: "tools", name: "Tools" }],
})

test("native failure restores exact text, image IDs, and MCP references even after HTTP accepted", () => {
  const store = storage(), restored: unknown[] = []
  const owner = createUiSendOwner(store, value => restored.push(value) ,desktopError, createChatSendOwner)
  const input = send()
  owner.begin(input)
  // Mutating the original input must not mutate the durable recovery snapshot.
  input.images![0]!.size = 55
  owner.wasFailed("send-1") // Simulate the accepted HTTP send before native failure.
  owner.terminal("repo-a", "send-1", "failed", true)
  expect(restored).toEqual([{ id: "send-1", conversationId: "repo-a",
    text: "Please inspect", images: [{ ...img, size: 31 }], mcpMentions: [{ serverId: "tools", name: "Tools" }] }])
  expect(owner.wasFailed("send-1")).toBe(false)
  owner.terminal("repo-a", "send-1", "failed", true)
  expect(restored).toHaveLength(1)
  expect(createUiSendOwner(store, () => { throw Error("Unexpected recovery") } ,desktopError, createChatSendOwner)).toBeDefined()
})

test("renderer crash keeps the upload metadata in persistent storage until native result reconciles", () => {
  const store = storage(), restored: unknown[] = []
  const crashed = createUiSendOwner(store, () => { throw Error("Original renderer crashed") } ,desktopError, createChatSendOwner)
  crashed.begin(send())
  const restarted = createUiSendOwner(store, input => restored.push(input) ,desktopError, createChatSendOwner)
  restarted.recoverOrphans("repo-a", new Set(["send-1"]))
  expect(restored).toHaveLength(0) // Native still executing: do not resubmit.
  restarted.recoverOrphans("repo-a", new Set())
  expect(restored).toEqual([{ id: "send-1", conversationId: "repo-a",
    text: "Please inspect", images: [img], mcpMentions: [{ serverId: "tools", name: "Tools" }] }])
  restarted.recoverOrphans("repo-a", new Set())
  expect(restored).toHaveLength(1)
})

test("completed and wrong-conversation receipts never restore a successful draft; rejected backup survives crash", () => {
  const store = storage(), restored: unknown[] = []
  const owner = createUiSendOwner(store, input => restored.push(input) ,desktopError, createChatSendOwner)
  owner.begin(send())
  owner.terminal("repo-b", "send-1", "failed")
  owner.terminal("repo-a", "send-1", "completed")
  expect(restored).toHaveLength(0)
  owner.begin(send())
  owner.rejected("send-1")
  expect(restored).toHaveLength(1)
  // COMPOSER-001: the submitted draft was cleared before transport; definite
  // rejection must restore it immediately and keep the crash recovery copy.
  const fresh: unknown[] = []
  const afterCrash = createUiSendOwner(store, draft => fresh.push(draft) ,desktopError, createChatSendOwner)
  afterCrash.recoverOrphans("repo-a", new Set())
  expect(fresh).toHaveLength(1)
  const retry = { ...send(), id: "send-2" }
  afterCrash.begin(retry)
  afterCrash.terminal("repo-a", "send-2", "completed")
  expect(store.getItem("hh.chat_workspace.unsettled_sends.v1")).toBe("[]")
})

test("storage failure prevents sending anything whose recovery snapshot cannot be kept", () => {
  const owner = createUiSendOwner({
    getItem: () => null,
    setItem: () => { throw Error("Storage blocked") },
  }, () => {} ,desktopError, createChatSendOwner)
  expect(() => owner.begin(send())).toThrow("Storage blocked")
})

test("native failure before HTTP ACK retracts optimistic row without duplicating Composer draft", async () => {
  const store = storage(), recovered: unknown[] = []
  const owner = createUiSendOwner(store, draft => recovered.push(draft) ,desktopError, createChatSendOwner)
  let finish!: (value: unknown) => void
  const backendAck = new Promise<unknown>(resolve => { finish = resolve })
  const stages: string[] = []
  const deps: Parameters<typeof owner.dispatch>[1] = {
    current: () => ({ owner: "repo-a", viewId: "visible" }),
    running: () => null, isRunning: () => false,
    optimistic: () => { stages.push("optimistic"); return () => { stages.push("retract") } },
    optimisticCancel: () => () => {},
    async request(request) {
      stages.push(request.method)
      return request.method === "send" ? backendAck : true
    },
    waitAccess: () => Promise.resolve(),
    status: () => {}, clearStatus: () => {},
    onNewSend: () => {}, report: cause => { throw cause },
  }
  const result = owner.dispatch(send(), deps)
  expect(stages).toEqual(["optimistic"])
  expect(store.getItem("hh.chat_workspace.unsettled_sends.v1")).toContain("Please inspect")
  await Promise.resolve(); await Promise.resolve()
  owner.terminal("repo-a", "send-1", "failed", true)
  expect(stages).toContain("retract")
  expect(recovered).toHaveLength(1) // COMPOSER-001: immediate clear, exact restore.
  finish({ accepted: true, sendId: "send-1" })
  expect(await result).toBe(false)
  owner.terminal("repo-a", "send-1", "failed", true)
  expect(recovered).toHaveLength(1)
})

test("HTTP ACK resolves Composer submission while terminal success releases recovery backup", async () => {
  const owner = createUiSendOwner(storage(), () => { throw Error("No recovery on success") } ,desktopError, createChatSendOwner)
  const deps: Parameters<typeof owner.dispatch>[1] = {
    current: () => ({ owner: "repo-a", viewId: "visible" }),
    running: () => null, isRunning: () => false,
    optimistic: () => () => {},
    optimisticCancel: () => () => {},
    request: async request => request.method === "send"
      ? { accepted: true, sendId: "send-1" } : true,
    waitAccess: async () => {},
    status: () => {}, clearStatus: () => {}, onNewSend: () => {},
    report: cause => { throw cause },
  }
  const response = owner.dispatch(send(), deps)
  expect(await response).toBe(true)
  expect(owner.wasFailed("send-1")).toBe(false)
  owner.terminal("repo-a", "send-1", "completed")
})

test("image intervention while another native Session runs remains in the Composer", () => {
  const store = storage()
  const owner = createUiSendOwner(store, () => {} ,desktopError, createChatSendOwner)
  const result = owner.dispatch(send(), {
    current: () => ({ owner: "repo-a", viewId: "visible" }),
    running: () => ({ sendId: "active" }), isRunning: () => true,
    optimistic: () => () => {}, optimisticCancel: () => () => {},
    request: async () => { throw Error("Must not submit image to text-only queue") },
    waitAccess: () => undefined, status: () => {}, clearStatus: () => {},
    onNewSend: () => {}, report: () => {},
  })
  expect(result).toBe(false)
  expect(store.raw.size).toBe(0)
})
