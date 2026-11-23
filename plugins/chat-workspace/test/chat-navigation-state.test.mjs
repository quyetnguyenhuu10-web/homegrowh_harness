import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openChatNavigationState, selectChatInitialConversation } from
  "../scripts/chat-navigation-state.mjs"

test("Chat owns durable collapsed repositories and most recent conversation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-chat-navigation-"))
  try {
    const state = await openChatNavigationState(directory)
    assert.deepEqual(state.snapshot(), { collapsedRepositories: [] })
    await state.setCollapsed(["d:/repo-a", "d:/repo-b", "d:/repo-a"])
    await state.setRecent("conversation-23")
    const snapshot = state.snapshot()
    snapshot.collapsedRepositories.push("unexpected")
    const restored = await openChatNavigationState(directory)
    assert.deepEqual(restored.snapshot(), {
      collapsedRepositories: ["d:/repo-a", "d:/repo-b"],
      recentConversationId: "conversation-23",
    })
    assert.deepEqual(await readdir(directory), ["chat-navigation.json"])
    await restored.setRecent(null)
    assert.deepEqual((await openChatNavigationState(directory)).snapshot(), {
      collapsedRepositories: ["d:/repo-a", "d:/repo-b"],
    })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("rapid navigation mutations are serialized without losing the latest choice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-chat-navigation-"))
  try {
    const state = await openChatNavigationState(directory)
    await Promise.all([
      state.setRecent("first"),
      state.setCollapsed(["d:/repo"]),
      state.setRecent("last"),
    ])
    await state.drain()
    assert.deepEqual((await openChatNavigationState(directory)).snapshot(), {
      collapsedRepositories: ["d:/repo"], recentConversationId: "last",
    })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Chat rejects malformed navigation state and mutation payloads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-chat-navigation-"))
  try {
    const state = await openChatNavigationState(directory)
    await assert.rejects(state.setCollapsed([null]), /Invalid collapsed/)
    await assert.rejects(state.setRecent("../other"), /Invalid recent/)
    assert.deepEqual(state.snapshot(), { collapsedRepositories: [] })
    await writeFile(join(directory, "chat-navigation.json"),
      JSON.stringify({ collapsedRepositories: "not-an-array" }))
    await assert.rejects(openChatNavigationState(directory), /Invalid Chat-local/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Chat auto startup prioritizes last selected link, then repo, then first link", () => {
  const links = [
    { conversationId: "first", repositoryPath: "D:/repo-a" },
    { conversationId: "last", repositoryPath: "D:/repo-b" },
    { conversationId: "third", repositoryPath: "D:/repo-c" },
  ]
  assert.equal(selectChatInitialConversation(links, "auto", "D:/repo-a", "last"), "last")
  assert.equal(selectChatInitialConversation(links, "auto", "D:/repo-b", "deleted"), "last")
  assert.equal(selectChatInitialConversation(links, "auto", "D:/unmatched", "deleted"), "first")
  assert.equal(selectChatInitialConversation(links, "third", "D:/repo-a", "last"), "third")
  assert.equal(selectChatInitialConversation(links, "new", "D:/repo-a", "last"), undefined)
  assert.equal(selectChatInitialConversation([], "auto", undefined, undefined), undefined)
})
