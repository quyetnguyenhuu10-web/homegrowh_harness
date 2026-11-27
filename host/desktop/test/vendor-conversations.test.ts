import { isChatUIProps, isChatUIAction } from "../../../package/desktop_protocol/src/protocol.public.js"
import { expect, test } from "bun:test"
import { createVendorConversationOwner } from "../../renderer/src/vendor_conversations.owner.js"
import { isRequest } from "../../../package/desktop_protocol/src/protocol.public.js"
import { createVendorConversationTabTitle } from "../../../package/desktop_protocol/src/vendor_title.public.js"

const failure = (operation: string, message: string) => ({ source: "desktop", operation, type: "permission_error", message, data: [], causes: [] })
const grant = (id: string) => () => ({ extensionId: id, surfaceId: `surface-${id}`, slotId: `slot-${id}` })
const conversation = { id: "c", title: "Chat", repositoryPath: "D:/repo", chat_vendor: { extension_id: "one" } }

test("A superseded vendor open never commits the older Host selection", async () => {
  const pending = new Map<string, () => void>()
  const selected: string[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure,
    async request() { return {value:conversation,error:null} },
    captureSelection(_extension, row) { return () => { selected.push(row.id) } },
  })
  owner.register({ open: row => new Promise<void>(resolve => { pending.set(row.id, resolve) }), close() {} })
  owner.scope("one", undefined, grant("one"))
  const old = owner.open(conversation)
  const next = owner.open({...conversation,id:"new"})
  pending.get("new")!(); await next
  pending.get("c")!(); await old
  expect(selected).toEqual(["new"])
})

test("scoped vendor capability never trusts a caller-supplied identity; close releases presentation only", async () => {
  const requests: unknown[] = [], pages: unknown[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request(id, action, input) {
    requests.push({ id, action, input })
    return { value: action === "create" ? { conversationId: "c" } : conversation, error: null }
  } })
  const unregister = owner.register({ async open(value, surface) { pages.push({ conversation: value, surface }) }, close(id, conversationId) { pages.push({ close: id, conversationId }) } })
  const scope = owner.scope("one", undefined, grant("one"))
  await scope.api.create({ repositoryPath: "D:/repo", extensionId: "two" } as { repositoryPath: string })
  await scope.api.open({ conversationId: "c", target: "extension_panel" })
  await scope.api.close({ conversationId: "c" })
  expect(requests).toMatchObject([{ id: "one", action: "create" }, { id: "one", action: "authorize" }, { id: "one", action: "authorize" }])
  expect(pages).toEqual([{ conversation, surface: grant("one")() }, { close: "surface-one", conversationId: "c" }])
  scope.dispose(); unregister()
  await expect(scope.api.create({ repositoryPath: "D:/repo" })).rejects.toMatchObject({ type: "permission_error" })
})

test("foreign conversation and original HHError are forwarded before any viewport is opened", async () => {
  const denied = failure("authorize", "foreign vendor")
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request() { return { value: null, error: denied } } })
  let opened = false
  owner.register({ async open() { opened = true }, close() {} })
  await expect(owner.scope("two", undefined, grant("two")).api.open({ conversationId: "c", target: "extension_panel" })).rejects.toBe(denied)
  expect(opened).toBe(false)
})

test("a replaced extension mount invalidates its old API without invalidating the new mount", async () => {
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request() { return { value: { conversationId: "c" }, error: null } } })
  const first = owner.scope("one", undefined, grant("one")), second = owner.scope("one", undefined, grant("one"))
  await expect(first.api.create({ repositoryPath: "D:/repo" })).rejects.toMatchObject({ type: "permission_error" })
  first.dispose()
  expect(await second.api.create({ repositoryPath: "D:/repo" })).toEqual({ conversationId: "c" })
  second.dispose()
  await expect(second.api.create({ repositoryPath: "D:/repo" })).rejects.toMatchObject({ type: "permission_error" })
})

test("three extension tabs change Host presentation only, never close or recreate a conversation", async () => {
  const modes: string[] = [], operations: string[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request() {
    return { value: conversation, error: null }
  } })
  owner.register({
    async open(value) { operations.push("open:" + value.id) },
    close(id) { operations.push("close:" + id) },
  })
  const scope = owner.scope("one", undefined, grant("one"), mode => modes.push(mode))
  await scope.api.open({ conversationId:"c", target:"extension_panel" })
  scope.api.setPresentation("overlay") // account tab
  scope.api.setPresentation("overlay") // navigation tab
  scope.api.setPresentation("chat") // chat tab
  expect(modes).toEqual(["overlay","overlay","chat"])
  expect(operations).toEqual(["open:c"])
  expect(() => scope.api.setPresentation("menu" as "chat")).toThrow()
  scope.dispose()
  expect(operations).toEqual(["open:c","close:surface-one"])
})

test("public wire validates vendor identity and action without a configured Host token", () => {
  const request = { method: "vendor_conversation", action: "create", extensionId: "one", repositoryPath: "D:/repo" }
  expect(isRequest(request)).toBe(true)
  expect(isRequest({ ...request, action: "unknown" })).toBe(false)
  expect(isRequest({ ...request, extensionId: "../foreign" })).toBe(false)
  expect(isRequest({ method: "vendor_conversation", action: "title", extensionId: "one",
    conversationId: "c" })).toBe(true)
  expect(isRequest({ method: "vendor_conversation", action: "title", extensionId: "one",
    conversationId: "../foreign" })).toBe(false)
})

test("extension asks Chat Workspace for its title, updates the Host tab and refreshes after rename", async () => {
  const requests: { id: string; action: string; input: object }[] = []
  const labels: { vendor: string; title: string }[] = []
  let currentTitle = "Hội thoại đầu tiên"
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction },
    error: failure,
    publishTabTitle(vendor, title) { labels.push({ vendor, title }) },
    async request(id, action, input) {
      requests.push({ id, action, input })
      return { error: null, value: action === "title" ? currentTitle : conversation }
    },
  })
  owner.register({ async open() {}, close() {} })
  const scope = owner.scope("one", undefined, grant("one"))
  const binding = createVendorConversationTabTitle(scope.api, cause => { throw cause })
  await scope.api.open({ conversationId: "c", target: "extension_panel" })
  binding.select("c")
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(labels.at(-1)).toEqual({ vendor:"one", title:currentTitle })
  expect(requests.at(-1)).toEqual({ id:"one", action:"title", input:{ conversationId:"c" } })
  currentTitle = "Tên hội thoại vừa đổi"
  owner.refresh([{ ...conversation, title: currentTitle }])
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(labels.at(-1)).toEqual({ vendor:"one", title:currentTitle })
  await expect(scope.api.getTitle({conversationId:"c"})).resolves.toBe(currentTitle)
  const labelsBeforeForeign = labels.length
  await expect(scope.api.getTitle({ conversationId:"foreign" })).resolves.toBe(currentTitle)
  expect(labels.length).toBe(labelsBeforeForeign)
  binding.dispose()
  const before = labels.length
  owner.refresh([{ ...conversation, title: currentTitle }])
  await new Promise(resolve => setTimeout(resolve, 0))
  // A disposed subscriber no longer consumes title buffer snapshots.
  expect(labels.length).toBe(before)
  expect(labels.at(-1)).toEqual({ vendor: "one", title: currentTitle })
  scope.dispose()
})

test("title buffer replays and follows new chats opened by Workspace, with no title requests on rename", async () => {
  const labels: string[] = [], requests: string[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure,
    publishTabTitle(_id, title) { labels.push(title) },
    async request(_id, action) { requests.push(action); return { error: null, value: conversation } },
  })
  owner.register({ async open() {}, close() {} })
  const scope = owner.scope("one", undefined, grant("one"))
  await owner.open(conversation)
  owner.refresh([conversation])
  const binding = createVendorConversationTabTitle(scope.api)
  await Promise.resolve()
  expect(labels.at(-1)).toBe("Chat")
  const next = { ...conversation, id: "new-chat", title: "New chat" }
  owner.refresh([conversation, next])
  await owner.open(next) // Header New Chat bypasses the extension's select()
  for (const title of ["First rename", "Second rename"]) {
    owner.refresh([{ ...next, title }])
    await Promise.resolve()
    expect(labels.at(-1)).toBe(title)
  }
  expect(requests).toEqual([])
  binding.dispose()
  const before = labels.length
  owner.refresh([{ ...next, title: "Disposed" }])
  await Promise.resolve()
  expect(labels).toHaveLength(before)
  scope.dispose()
})

test("a slow title lookup cannot overwrite a newer title or a different selected conversation", async () => {
  const pending: Array<(title: string) => void> = []
  const labels: string[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction },
    error: failure,
    publishTabTitle(_id, title) { labels.push(title) },
    async request(_id, action, input) {
      if (action === "title") return { error: null, value: await new Promise<string>(
        resolve => pending.push(resolve)) }
      return { error: null, value: { ...conversation, id: (input as { conversationId: string }).conversationId } }
    },
  })
  owner.register({ async open() {}, close() {} })
  const scope = owner.scope("one", undefined, grant("one"))
  await scope.api.open({ conversationId: "c", target: "extension_panel" })
  void scope.api.getTitle({ conversationId: "c" }) // older title request
  void scope.api.getTitle({ conversationId: "c" }) // newer title request
  expect(pending).toHaveLength(2)
  pending[1]!("Tên hội thoại mới")
  await new Promise(resolve => setTimeout(resolve, 0))
  pending[0]!("Tên cũ đến muộn")
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(labels.at(-1)).toBe("Tên hội thoại mới")
  await scope.api.open({ conversationId: "next", target: "extension_panel" })
  const late = scope.api.getTitle({ conversationId: "next" }).catch(() => {})
  expect(pending).toHaveLength(3)
  scope.dispose()
  pending[2]!("Không được xuất hiện khi đóng tab")
  await new Promise(resolve => setTimeout(resolve, 0))
  await late
  expect(labels.at(-1)).toBe("Chat")
})


test("reopening/replacing a conversation reuses the mount's inline outlet; disposal releases only that surface", async () => {
  let allocations = 0
  const opened: { id: string; surfaceId: string; slotId: string }[] = [], closed: string[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request(_id, _action, input) {
    return { value: { ...conversation, id: (input as { conversationId: string }).conversationId }, error: null }
  } })
  owner.register({ async open(value, surface) { opened.push({ id: value.id, surfaceId: surface.surfaceId, slotId: surface.slotId }) },
    close(surfaceId) { closed.push(surfaceId) } })
  const scope = owner.scope("one", undefined, () => { allocations++; return grant("one")() })
  await scope.api.open({ conversationId: "c", target: "extension_panel" })
  await scope.api.open({ conversationId: "second", target: "extension_panel" })
  await owner.open({ ...conversation, id: "second" })
  expect(allocations).toBe(1)
  expect(opened).toEqual(["c", "second", "second"].map(id => ({ id, surfaceId: "surface-one", slotId: "slot-one" })))
  await scope.api.close({ conversationId: "c" }) // stale close cannot unmount the newer conversation
  expect(closed).toEqual([])
  scope.dispose()
  expect(closed).toEqual(["surface-one"])
  await expect(owner.open(conversation)).rejects.toMatchObject({ operation: "vendor_conversation" })
})


test("title buffers are scoped to each vendor, replay late, and release disposed subscriptions", async () => {
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request() { return { value: conversation, error: null } } })
  owner.register({ async open() {}, close() {} })
  const one = owner.scope("one", undefined, grant("one"))
  const two = owner.scope("two", undefined, grant("two"))
  const foreign = { ...conversation, id: "other", chat_vendor: { extension_id: "two" } }
  await owner.open(conversation)
  await owner.open(foreign)
  owner.refresh([conversation, foreign])
  const first: string[] = [], second: string[] = []
  const stop = one.api.subscribeTitles(value => first.push(value.title))
  two.api.subscribeTitles(value => second.push(value.title))
  expect(first).toEqual(["Chat"])
  expect(second).toEqual(["Chat"])
  owner.refresh([{ ...conversation, title: "One renamed" }, { ...foreign, title: "Two renamed" }])
  expect(first.at(-1)).toBe("One renamed")
  expect(second.at(-1)).toBe("Two renamed")
  stop(); two.dispose()
  owner.refresh([{ ...conversation, title: "Not consumed" }, { ...foreign, title: "Not consumed" }])
  expect(first).toHaveLength(2)
  expect(second).toHaveLength(2)
  one.dispose()
})


test("conversation buffer replays vendor snapshots, isolates mutations and clears deleted entries without queries", () => {
  const requests: string[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request(_id, action) {
    requests.push(action); return { value: null, error: null }
  } })
  const one = owner.scope("one", undefined, grant("one"))
  const two = owner.scope("two", undefined, grant("two"))
  const first: string[][] = [], second: string[][] = []
  one.api.subscribeConversations(values => first.push(values.map(value => value.title)))
  expect(first).toEqual([]) // not loaded is different from an empty authoritative catalog
  const foreign = { ...conversation, id: "foreign", title: "Other", chat_vendor: { extension_id: "two" } }
  owner.refresh([conversation, foreign, { ...conversation, id: "ordinary", chat_vendor: undefined }])
  two.api.subscribeConversations(values => second.push(values.map(value => value.title)))
  expect(first).toEqual([["Chat"]])
  expect(second).toEqual([["Other"]])
  const stop = one.api.subscribeConversations(values => {
    if (values[0]) { values[0].title = "tampered"; values[0].chat_vendor!.extension_id = "two" }
  })
  const late: string[][] = []
  one.api.subscribeConversations(values => late.push(values.map(value => value.title)))
  expect(late).toEqual([["Chat"]])
  owner.refresh([{ ...conversation, title: "Renamed" }, { ...conversation, id: "new", title: "Created" }, foreign])
  expect(first.at(-1)).toEqual(["Renamed", "Created"])
  expect(late.at(-1)).toEqual(["Renamed", "Created"])
  stop(); two.dispose()
  owner.refresh([])
  expect(first.at(-1)).toEqual([])
  expect(second).toHaveLength(2)
  const empty: unknown[] = []
  one.api.subscribeConversations(values => empty.push(values))
  expect(empty).toEqual([[]])
  one.dispose()
  expect(() => one.api.subscribeConversations(() => {})).toThrow()
  expect(requests).toEqual([])
})

test("conversation buffer ignores replaced mounts and honors unsubscribe", () => {
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure, async request() { return { value: null, error: null } } })
  const old = owner.scope("one", undefined, grant("one"))
  let oldCalls = 0, calls = 0
  old.api.subscribeConversations(() => { oldCalls++ })
  const current = owner.scope("one", undefined, grant("one"))
  const stop = current.api.subscribeConversations(() => { calls++ })
  expect(() => old.api.subscribeConversations(() => {})).toThrow()
  owner.refresh([conversation])
  expect(oldCalls).toBe(0)
  expect(calls).toBe(1)
  old.dispose(); stop(); stop()
  owner.refresh([])
  expect(calls).toBe(1)
  current.dispose()
})

test("repository subscriptions replay from the Workspace catalog and push only on real repo add/remove across vendors", () => {
  const requests: string[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure,
    async request(_id, action) { requests.push(action); return { value: null, error: null } },
  })
  const codex = owner.scope("codex-gateway", undefined, grant("codex-gateway"))
  const antigravity = owner.scope("antigravity", undefined, grant("antigravity"))
  const fromCodex: { path: string; name: string }[][] = []
  const fromAntigravity: { path: string; name: string }[][] = []
  codex.api.subscribeRepositories(values => {
    // A consumer mutating its snapshot cannot change the source or another listener's copy.
    if (values[0]) values[0].name = "tampered"
  })
  codex.api.subscribeRepositories(values => fromCodex.push(values))
  expect(fromCodex).toEqual([]) // No catalog yet: do not invent an empty initial snapshot.
  const alpha = { ...conversation, id: "alpha", repositoryPath: "D:/alpha",
    chat_vendor: { extension_id: "codex-gateway" } }
  const beta = { ...conversation, id: "beta", repositoryPath: "D:/beta",
    chat_vendor: { extension_id: "antigravity" } }
  const expectedAlpha = [{ path: "D:/alpha", name: "alpha" }]
  const expectedBoth = [...expectedAlpha, { path: "D:/beta", name: "beta" }]
  owner.refresh([alpha]) // first authoritative snapshot
  antigravity.api.subscribeRepositories(values => fromAntigravity.push(values))
  expect(fromCodex).toEqual([expectedAlpha])
  expect(fromAntigravity).toEqual([expectedAlpha]) // foreign vendor's repo is visible to both
  owner.refresh([alpha, { ...alpha, id: "another-chat" }])
  owner.refresh([{ ...alpha, title: "Renamed" }, { ...alpha, id: "another-chat" }])
  expect(fromCodex).toHaveLength(1) // No push on duplicate conversations or titles.
  owner.refresh([alpha, beta])
  expect(fromCodex.at(-1)).toEqual(expectedBoth)
  expect(fromAntigravity.at(-1)).toEqual(expectedBoth)
  const late: { path: string; name: string }[][] = []
  antigravity.api.subscribeRepositories(values => late.push(values))
  expect(late).toEqual([expectedBoth])
  owner.refresh([beta])
  expect(fromCodex.at(-1)).toEqual([{ path: "D:/beta", name: "beta" }])
  owner.refresh([]) // Last chat in the repo was removed.
  expect(fromCodex.at(-1)).toEqual([])
  expect(fromAntigravity.at(-1)).toEqual([])
  const empty: { path: string; name: string }[][] = []
  codex.api.subscribeRepositories(values => empty.push(values))
  expect(empty).toEqual([[]])
  expect(requests).toEqual([]) // Real catalog events, no remote query or polling.
  codex.dispose(); antigravity.dispose()
})

test("repository subscriptions dispose with their mount, ignore replacements and allow idempotent unsubscribe", () => {
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure,
    async request() { return { value: null, error: null } },
  })
  owner.refresh([])
  const old = owner.scope("codex-gateway", undefined, grant("codex-gateway"))
  let oldCalls = 0, currentCalls = 0, unrelatedCalls = 0
  old.api.subscribeRepositories(() => { oldCalls++ })
  expect(oldCalls).toBe(1) // Replays the loaded, empty catalog.
  const unrelated = owner.scope("antigravity", undefined, grant("antigravity"))
  unrelated.api.subscribeRepositories(() => { unrelatedCalls++ })
  const current = owner.scope("codex-gateway", undefined, grant("codex-gateway"))
  const stop = current.api.subscribeRepositories(() => { currentCalls++ })
  expect(currentCalls).toBe(1)
  expect(() => old.api.subscribeRepositories(() => {})).toThrow()
  expect(() => current.api.subscribeRepositories(null as never)).toThrow()
  owner.refresh([conversation])
  expect(oldCalls).toBe(1)
  expect(currentCalls).toBe(2)
  expect(unrelatedCalls).toBe(2)
  old.dispose(); stop(); stop()
  owner.refresh([])
  expect(currentCalls).toBe(2)
  current.dispose()
  owner.refresh([conversation])
  expect(unrelatedCalls).toBe(4)
  expect(() => current.api.subscribeRepositories(() => {})).toThrow()
  unrelated.dispose()
  owner.refresh([])
  expect(unrelatedCalls).toBe(4)
})
