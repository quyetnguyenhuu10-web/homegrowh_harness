import { test } from "node:test"
import assert from "node:assert/strict"
import { composeChatNavigationCatalog } from "../scripts/chat-navigation-catalog.mjs"

const flats = [
  { id: "conversation-b", title: "B title", directory: "Z:/root/private-b",
    databaseFile: "conversation.db" },
  { id: "conversation-a", title: "A title", directory: "Z:/root/private-a",
    databaseFile: "conversation.db" },
]
const links = [
  { conversationId: "conversation-a", repositoryPath: "D:/repo-one",
    chat_vendor: { extension_id: "vendor" }, modelDirectory: "D:/metadata/a" },
  { conversationId: "conversation-b", repositoryPath: "D:/repo-two",
    modelDirectory: "D:/metadata/b" },
]

test("Chat independently composes navigation in flat catalog order without leaking Root paths", () => {
  assert.deepEqual(composeChatNavigationCatalog(flats, links), [
    { id: "conversation-b", title: "B title", repositoryPath: "D:/repo-two" },
    { id: "conversation-a", title: "A title", repositoryPath: "D:/repo-one",
      chat_vendor: { extension_id: "vendor" } },
  ])
  const serialized = JSON.stringify(composeChatNavigationCatalog(flats, links))
  assert.equal(serialized.includes("root/private"), false)
  assert.equal(serialized.includes("metadata/"), false)
  assert.equal(serialized.includes("databaseFile"), false)
})

test("Chat refuses unmatched or duplicate Root/Chat IDs instead of inventing repository ownership", () => {
  assert.throws(() => composeChatNavigationCatalog(flats, links.slice(0, 1)), /no Chat-owned/)
  assert.throws(() => composeChatNavigationCatalog(flats.slice(0, 1), links), /no Root flat/)
  assert.throws(() => composeChatNavigationCatalog([flats[0], flats[0]], links), /duplicate flat/)
  assert.throws(() => composeChatNavigationCatalog(flats, [links[0], links[0]]), /duplicate repository/)
  assert.throws(() => composeChatNavigationCatalog(flats, [{ ...links[0], chat_vendor: { extension_id: 0 } },
    links[1]]), /invalid vendor/)
})
