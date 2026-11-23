import { expect, test } from "bun:test"
import { createInterventionQueue } from "../../package/chat-client/src/intervention.public.ts"

const input = (id: string, text: string) => ({
  id, text, conversationId: "convA",
})

test("drafts belong to a conversation and Send, and cannot produce a row before native proof", () => {
  const emitted: { owner: string; statuses: string[]; ids: string[] }[] = []
  const queue = createInterventionQueue((owner, drafts) => emitted.push({
    owner, statuses: drafts.map(draft => draft.status), ids: drafts.map(draft => draft.id),
  }))
  expect(queue.add(input("a", "A"), "convA", "send-1").status).toBe("queued")
  expect(queue.list("convA")[0]).toEqual({ type: "intervention", ...input("a", "A"), status: "queued" })
  queue.add(input("b", "B"), "convA", "send-1")
  queue.add({ ...input("c", "C"), conversationId: "convB" }, "convB", "send-2")
  expect(queue.list("convA").map(draft => draft.id)).toEqual(["a", "b"])
  expect(queue.list("convB").map(draft => draft.id)).toEqual(["c"])
  expect(queue.remove("convA", "b", "send-1")).toBe(true)
  expect(queue.list("convA").map(draft => draft.id)).toEqual(["a"])

  const confirming = queue.beginConfirm("convA", "a", "send-1")
  expect(confirming.alreadySubmitting).toBe(false)
  expect(queue.beginConfirm("convA", "a", "send-1").alreadySubmitting).toBe(true)
  expect(() => queue.remove("convA", "a", "send-1")).toThrow()
  expect(queue.list("convA")[0]?.status).toBe("submitting")
  const native = queue.forProof("convA", "a", "send-1")
  expect(native?.text).toBe("A")
  // Receipt from enqueue_user_message alone is insufficient to clear a draft.
  expect(queue.list("convA").map(draft => draft.id)).toEqual(["a"])
  queue.accepted("convA", "a", "send-1")
  expect(queue.list("convA")).toEqual([])
  expect(queue.forProof("convA", "a", "send-1")).toBeNull() // duplicate native event
  expect(queue.list("convB").map(draft => draft.id)).toEqual(["c"])
  expect(emitted.at(-1)).toEqual({ owner: "convA", statuses: [], ids: [] })
})

test("native rejection restores removable draft without silently losing its content", () => {
  const snapshots: string[][] = []
  const queue = createInterventionQueue((_owner, drafts) => snapshots.push(drafts.map(d => d.status)))
  queue.add(input("a", "Original"), "convA", "send-1")
  queue.beginConfirm("convA", "a", "send-1")
  queue.confirmFailed("convA", "a", "send-1")
  expect(queue.list("convA")[0]).toMatchObject({ text: "Original", status: "queued" })
  expect(queue.forProof.bind(null, "convA", "a", "send-1")).toThrow()
  expect(() => queue.beginConfirm("convA", "a", "send-2")).toThrow()
  expect(queue.remove("convA", "a", "send-1")).toBe(true)
  expect(snapshots).toEqual([["queued"], ["submitting"], ["queued"], []])
})

test("ambiguous ACK leaves proof eligibility intact, unlike a definitive native rejection", () => {
  const queue = createInterventionQueue(() => {})
  queue.add(input("race", "User intervention"), "convA", "send-1")
  // Native received opcode 18 but its receipt delivery failed. Keep the
  // draft submitting, since the actual provider proof may still arrive.
  queue.beginConfirm("convA", "race", "send-1")
  expect(queue.list("convA")[0]).toMatchObject({ id: "race", status: "submitting" })
  expect(queue.forProof("convA", "race", "send-1")?.text).toBe("User intervention")
  queue.accepted("convA", "race", "send-1")
  expect(queue.list("convA")).toEqual([])
  expect(queue.forProof("convA", "race", "send-1")).toBeNull()
  expect(() => queue.forProof("convA", "race", "send-2")).toThrow()
  queue.add(input("not-submitted", "Never confirmed"), "convA", "send-1")
  expect(() => queue.forProof("convA", "not-submitted", "send-1")).toThrow()
  queue.beginConfirm("convA", "not-submitted", "send-1")
  queue.confirmFailed("convA", "not-submitted", "send-1")
  expect(() => queue.forProof("convA", "not-submitted", "send-1")).toThrow()
})

test("identity/content conflicts, empty input and attachments never enter a native text queue", () => {
  const queue = createInterventionQueue(() => {})
  queue.add(input("a", "Original"), "convA", "send-1")
  expect(queue.add(input("a", "Original"), "convA", "send-1").status).toBe("queued")
  expect(() => queue.add(input("a", "Modified"), "convA", "send-1")).toThrow()
  expect(() => queue.add(input("a", "Original"), "convA", "send-2")).toThrow()
  expect(() => queue.add(input("empty", "   "), "convA", "send-1")).toThrow()
  expect(() => queue.add({ ...input("img", "With image"), images: [{ id: "a".repeat(64), mime: "image/png", size: 1 }] },
    "convA", "send-1")).toThrow()
  expect(() => queue.add({ ...input("config", "Do not attach settings"),
    items: { model_id: "other", access: "all" } }, "convA", "send-1")).toThrow()
  expect(queue.list("convA").map(d => d.id)).toEqual(["a"])
  queue.clear("convA")
  expect(queue.list("convA")).toEqual([])
})

test("editing preserves the queued identity and submits only the revised prompt", () => {
  const snapshots: string[] = []
  const queue = createInterventionQueue((_owner, drafts) => snapshots.push(drafts[0]?.text ?? "empty"))
  queue.add(input("edit-one", "Ban đầu"), "convA", "send-1")
  const edited = queue.edit("convA", "edit-one", "Nội dung đã sửa\nDòng tiếp", "send-1")
  expect(edited).toMatchObject({ id: "edit-one", text: "Nội dung đã sửa\nDòng tiếp", status: "queued" })
  expect(queue.list("convA")[0]?.text).toBe("Nội dung đã sửa\nDòng tiếp")
  expect(snapshots).toEqual(["Ban đầu", "Nội dung đã sửa\nDòng tiếp"])
  expect(() => queue.edit("convA", "edit-one", "Sai phiên", "send-2")).toThrow()
  expect(() => queue.edit("convA", "edit-one", "  ", "send-1")).toThrow()
  expect(() => queue.edit("convA", "edit-one", "a".repeat(65537), "send-1")).toThrow()
  expect(queue.beginConfirm("convA", "edit-one", "send-1").draft.text).toBe("Nội dung đã sửa\nDòng tiếp")
  expect(() => queue.edit("convA", "edit-one", "Quá muộn", "send-1")).toThrow()
  expect(queue.forProof("convA", "edit-one", "send-1")?.text).toBe("Nội dung đã sửa\nDòng tiếp")
  queue.accepted("convA", "edit-one", "send-1")
  expect(() => queue.edit("convA", "edit-one", "Đã gửi", "send-1")).toThrow()
})
