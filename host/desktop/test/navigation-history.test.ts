import { expect, test } from "bun:test"
import { createNavigationHistory } from "../../renderer/src/navigation_history.owner.js"

const home = (conversationId: string) => ({ view: "home" as const, conversationId })
const mcp = (conversationId: string) => ({ view: "mcp" as const, conversationId })

test("Host navigation records conversations and MCP without duplicate visits", async () => {
  const history = createNavigationHistory()
  const destinations: string[] = []
  history.setNavigateHandler(async location => { destinations.push(location.view + ":" + location.conversationId) })
  history.visit(home("A"))
  history.visit(home("A"))
  expect(history.snapshot().entries).toEqual([home("A")])
  history.visit(mcp("A"))
  history.visit(home("B"))
  expect(history.snapshot()).toMatchObject({ index: 2, canBack: true, canForward: false })
  await history.travel(-1)
  expect(history.snapshot()).toMatchObject({ current: mcp("A"), index: 1, canForward: true })
  await history.travel(-1)
  expect(history.snapshot()).toMatchObject({ current: home("A"), index: 0, canBack: false })
  await history.travel(1)
  expect(destinations).toEqual(["mcp:A", "home:A", "mcp:A"])
  history.visit(home("C"))
  expect(history.snapshot()).toMatchObject({ index: 2, canForward: false,
    entries: [home("A"), mcp("A"), home("C")] })
})

test("Host navigation does not advance history when restore fails", async () => {
  const history = createNavigationHistory()
  history.visit(home("A"))
  history.visit(home("B"))
  history.setNavigateHandler(async () => { throw Error("Conversation no longer available") })
  await expect(history.travel(-1)).rejects.toThrow("Conversation no longer available")
  expect(history.snapshot()).toMatchObject({ current: home("B"), index: 1, canBack: true,
    pending: false })
})

test("Host navigation prevents competing transitions and skips record during restoration", async () => {
  const history = createNavigationHistory()
  history.visit(home("A"))
  history.visit(home("B"))
  let resolve!: () => void
  history.setNavigateHandler(async target => {
    history.visit(target) // A restored navigation must not push a new visit.
    await new Promise<void>(done => { resolve = done })
  })
  const back = history.travel(-1)
  expect(history.snapshot()).toMatchObject({ pending: true, canBack: false, canForward: false })
  await history.travel(1)
  expect(history.snapshot().entries).toHaveLength(2)
  resolve()
  await back
  expect(history.snapshot()).toMatchObject({ index: 0, canForward: true, pending: false })
})

test("deleting a conversation removes all of its Home and MCP destinations without breaking Back/Forward", async () => {
  const history = createNavigationHistory()
  history.visit(home("A"))
  history.visit(mcp("A"))
  history.visit(home("B"))
  history.visit(home("C"))
  history.forgetConversation("A")
  expect(history.snapshot()).toMatchObject({ entries: [home("B"), home("C")],
    current: home("C"), index: 1, canBack: true })
  history.setNavigateHandler(async () => undefined)
  await history.travel(-1)
  expect(history.snapshot().current).toEqual(home("B"))
  history.forgetConversation("B")
  expect(history.snapshot()).toMatchObject({ entries: [home("C")], current: home("C"),
    index: 0, canBack: false, canForward: false })
  history.forgetConversation("C")
  expect(history.snapshot()).toMatchObject({ entries: [], current: null, index: -1,
    canBack: false, canForward: false })
})

test("Back/Forward preserves repeated destinations instead of jumping to their first occurrence", async () => {
  const history = createNavigationHistory()
  history.visit(home("A"))
  history.visit(home("B"))
  history.visit(home("A"))
  history.setNavigateHandler(async () => undefined)
  await history.travel(-1)
  expect(history.snapshot().index).toBe(1)
  await history.travel(1)
  expect(history.snapshot().index).toBe(2)
})

// Navigation state is tested by its Host owner, not by an extension.
test("Home navigation history records and restores Personalization independently of MCP", async () => {
  const history = createNavigationHistory()
  const locations: string[] = []
  history.setNavigateHandler(async location => { locations.push(location.view) })
  history.visit({ view: "home", conversationId: "one" })
  history.visit({ view: "personalization", conversationId: "one" })
  history.visit({ view: "mcp", conversationId: "one" })
  await history.travel(-1)
  expect(locations).toEqual(["personalization"])
  await history.travel(-1)
  expect(locations).toEqual(["personalization", "home"])
})

