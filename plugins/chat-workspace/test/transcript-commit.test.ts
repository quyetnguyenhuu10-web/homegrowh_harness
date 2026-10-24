import { expect, test } from "bun:test"
import { TranscriptCommitBoundary } from "../../../package/chat-workspace/src/presentation/chat_container/transcript_commit.js"
import type { ChatRenderItem } from "../../../package/chat-workspace/src/presentation/chat_container/types.js"

const oldRows: readonly ChatRenderItem[] = [{ id: "a", type: "user", content: "Question" }]
const newRows: readonly ChatRenderItem[] = [{ id: "older", type: "reply", content: "History" }, ...oldRows]

test("commit boundary captures current input immediately before mutation, not notification time", () => {
  let offset = -5
  let captures = 0
  const restored: number[] = []
  const props = { rows: newRows, capture: () => { captures++; return offset },
    committed: (snapshot: number) => { restored.push(snapshot) }, children: null }
  const previous = { ...props, rows: oldRows }
  const boundary = new TranscriptCommitBoundary(props)
  offset = -78 // user keeps scrolling after the notification, before DOM commit
  const snapshot = boundary.getSnapshotBeforeUpdate(previous)
  offset = 200 // React mutates the DOM after the snapshot
  boundary.componentDidUpdate(previous, {}, snapshot)
  expect(captures).toBe(1)
  expect(restored).toEqual([-78])
  expect(boundary.render()).toBeNull() // no extra DOM wrapper/layout box
})

test("unrelated renders and missing snapshots do not restore an old scroll intent", () => {
  let captures = 0, restores = 0
  const props = { rows: oldRows, capture: () => { captures++; return null },
    committed: (_snapshot: number) => { restores++ }, children: "unchanged children" }
  const boundary = new TranscriptCommitBoundary<number>(props)
  const unchanged = boundary.getSnapshotBeforeUpdate(props)
  boundary.componentDidUpdate(props, {}, unchanged)
  expect(captures).toBe(0)
  const previous = { ...props, rows: newRows }
  const absent = boundary.getSnapshotBeforeUpdate(previous)
  boundary.componentDidUpdate(previous, {}, absent)
  expect(captures).toBe(1)
  expect(restores).toBe(0)
  expect(boundary.render()).toBe("unchanged children")
})
