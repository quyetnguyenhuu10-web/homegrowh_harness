import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const require = createRequire(new URL("../../host/desktop/package.json", import.meta.url))
const { build } = require("esbuild")
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/backend/workspace_rpc_adapter.public.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", target: "node24", write: false,
  alias: {
    "@hh/desktop-protocol": fileURLToPath(new URL(
      "../../package/desktop_protocol/src/protocol.public.ts", import.meta.url)),
    "@hh/error-contract": fileURLToPath(new URL(
      "../../package/error_contract/error.mjs", import.meta.url)),
  },
})
const moduleUrl = "data:text/javascript;base64,"
  + Buffer.from(outputFiles[0].contents).toString("base64")
const { createWorkspaceRpcAdapters } = await import(moduleUrl)

test("Root sends only conversation identity to the Chat-owned model catalog", async () => {
  const snapshot = {
    models: [], staticModels: [], modelCatalogToken: "unchanged",
    modelCatalogRevision: 1, activeModelId: "model",
  }
  const calls = []
  const selection = { model_id: "model" }
  const rpc = {
    onEvent: () => () => undefined,
    call: async (operation, input) => {
      calls.push({ operation, input })
      return operation === "model.open" || operation === "model.validate"
        ? selection : undefined
    },
  }
  const { adapters } = createWorkspaceRpcAdapters(rpc, {
    dbPath: "D:/chat/workspace.sqlite", links: [], selectedId: "conversation-1",
    conversations: [], collapsedRepositories: [], accessOptions: [], model: snapshot,
  }, () => undefined)
  const catalog = await adapters.createModelCatalog({ runtimePath: "C:/root/runtime.toml" })
  const owner = { id: "conversation-1", directory: "C:/root/private",
    databaseFile: "conversation.db", repositoryPath: "C:/root/repository" }
  assert.deepEqual(await catalog.openModel(owner), selection)
  assert.deepEqual(await catalog.validateModel(owner, selection), selection)
  await catalog.saveModel(owner, selection)
  assert.deepEqual(calls, [
    { operation: "model.open", input: { owner: { id: owner.id } } },
    { operation: "model.validate", input: { owner: { id: owner.id }, selection } },
    { operation: "model.save", input: { owner: { id: owner.id }, selection } },
  ])
})

test("Root forwards repository disclosure preferences to Chat without persisting them", async () => {
  const calls = []
  const rpc = {
    onEvent: () => () => undefined,
    call: async (operation, input) => {
      calls.push({ operation, input })
      if (operation === "navigation.set_collapsed") return true
      throw Error("Unexpected Workspace capability: " + operation)
    },
  }
  const { adapters } = createWorkspaceRpcAdapters(rpc, {
    dbPath: "D:/chat/workspace.sqlite", links: [], selectedId: "conversation-1",
    conversations: [], collapsedRepositories: ["d:/closed"], accessOptions: [],
    model: { models: [], staticModels: [], modelCatalogToken: "unchanged",
      modelCatalogRevision: 1, activeModelId: "model" },
  }, () => undefined)
  assert.deepEqual(adapters.collapsedRepositories(), ["d:/closed"])
  await adapters.setCollapsedRepositories(["d:/new", "d:/new"])
  assert.deepEqual(adapters.collapsedRepositories(), ["d:/new"])
  assert.deepEqual(calls, [{
    operation: "navigation.set_collapsed", input: { paths: ["d:/new"] },
  }])
  await assert.rejects(adapters.setCollapsedRepositories(["\0invalid"]))
})

test("Root relays the Chat-composed navigation projection without joining repository metadata", async () => {
  const model = { models: [], staticModels: [], modelCatalogToken: "token",
    modelCatalogRevision: 1, activeModelId: "model" }
  const initial = [{ id: "conversation-a", title: "Original", repositoryPath: "D:/chat-local",
    chat_vendor: { extension_id: "vendor-one" } }]
  const revised = [{ id: "conversation-a", title: "Renamed", repositoryPath: "D:/chat-local" }]
  const calls = []
  const rpc = {
    onEvent: () => () => undefined,
    call: async (operation, args) => {
      calls.push([operation, args])
      if (operation === "navigation.snapshot") return revised
      throw Error("Unexpected Root-to-Chat operation " + operation)
    },
  }
  const { adapters } = createWorkspaceRpcAdapters(rpc, {
    dbPath: "D:/chat/workspace.sqlite", links: [], selectedId: "conversation-a",
    conversations: initial, collapsedRepositories: [], accessOptions: [], model,
  }, () => undefined)
  const copy = adapters.navigationSnapshot()
  copy[0].title = "Local mutation"
  copy[0].chat_vendor.extension_id = "tampered"
  assert.deepEqual(adapters.navigationSnapshot(), initial)
  await adapters.refreshNavigation()
  assert.deepEqual(adapters.navigationSnapshot(), revised)
  assert.deepEqual(calls, [["navigation.snapshot", {}]])
  assert.equal(Object.hasOwn(adapters.navigationSnapshot()[0], "directory"), false)
  assert.equal(Object.hasOwn(adapters.navigationSnapshot()[0], "databaseFile"), false)
})

test("Chat-owned navigation refresh follows create and confirmed delete without Root rejoining", async () => {
  const model = { models: [], staticModels: [], modelCatalogToken: "token",
    modelCatalogRevision: 1, activeModelId: "model" }
  const createdLink = { conversationId: "new-chat", repositoryPath: "D:/chat-repo",
    repositoryFile: "D:/chat-meta/new-chat/repo.json",
    modelDirectory: "D:/chat-meta/new-chat" }
  const calls = []
  let created = false
  let deleted = false
  const rpc = {
    onEvent: () => () => undefined,
    call: async (operation, args) => {
      calls.push([operation, args])
      if (operation === "conversation.create") {
        created = true
        return { id: "new-chat", title: "New conversation",
          directory: "R:/root/new-chat", databaseFile: "conversation.db", link: createdLink }
      }
      if (operation === "conversation.delete") {
        deleted = true
        return { deletedId: "new-chat", selectedId: null }
      }
      if (operation === "repository.snapshot")
        return created && !deleted ? [createdLink] : []
      if (operation === "navigation.snapshot")
        return created && !deleted
          ? [{ id: "new-chat", title: "New conversation", repositoryPath: "D:/chat-repo" }]
          : []
      throw Error("Unexpected Chat RPC " + operation)
    },
  }
  const { adapters, workspaceStore } = createWorkspaceRpcAdapters(rpc, {
    dbPath: "D:/chat/workspace.sqlite", links: [], selectedId: "old-chat",
    conversations: [], collapsedRepositories: [], accessOptions: [], model,
  }, () => undefined)
  const receipt = await adapters.createWorkspaceConversation("D:/chat-repo")
  assert.equal(receipt.id, "new-chat")
  assert.deepEqual(adapters.navigationSnapshot(), [{
    id: "new-chat", title: "New conversation", repositoryPath: "D:/chat-repo",
  }])
  assert.equal(workspaceStore.get("new-chat").repositoryPath, "D:/chat-repo")
  assert.deepEqual(await adapters.deleteWorkspaceConversation("new-chat"),
    { deletedId: "new-chat", selectedId: null })
  assert.deepEqual(adapters.navigationSnapshot(), [])
  assert.equal(workspaceStore.get("new-chat"), null)
  assert.equal(calls.filter(([name]) => name === "navigation.snapshot").length, 2)
})
