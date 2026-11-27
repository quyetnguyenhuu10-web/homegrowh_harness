import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createActiveRepositoryBuffer } from "../../renderer/src/active_repository_buffer.owner.js"

test("active repository buffer works in Electron sandboxed preload without Node builtins", () => {
  const source = readFileSync(new URL("../../renderer/src/active_repository_buffer.owner.ts", import.meta.url), "utf8")
  expect(source).not.toMatch(/(?:from|require\()\s*["']node:/)
  expect(source).not.toContain("process.platform")
})

test("active repo emits only on repository change, never on conversation switch in same repo", () => {
  const buffer = createActiveRepositoryBuffer()
  const seen: string[] = []
  const dispose = buffer.register("github", value => { if (value) seen.push(value.repositoryPath) })
  expect(buffer.publish({ conversationId: "chat-A1", repositoryPath: "D:/repo-a" })).toBe(true)
  expect(buffer.publish({ conversationId: "chat-A2", repositoryPath: "D:/repo-a" })).toBe(false)
  expect(buffer.current()?.conversationId).toBe("chat-A2")
  expect(seen).toEqual(["D:/repo-a"])
  expect(buffer.publish({ conversationId: "chat-B1", repositoryPath: "D:/repo-b" })).toBe(true)
  expect(seen).toEqual(["D:/repo-a", "D:/repo-b"])
  dispose()
  buffer.publish({ conversationId: "chat-C1", repositoryPath: "D:/repo-c" })
  expect(seen).toHaveLength(2)
})

test("Git registers its buffer itself, receives latest snapshot and removes only its subscription", () => {
  const buffer = createActiveRepositoryBuffer()
  buffer.publish({ conversationId: "first", repositoryPath: "D:/a" })
  const seen: string[] = []
  const dispose = buffer.register("github", value => { if (value) seen.push(value.repositoryPath) })
  expect(seen).toEqual(["D:/a"])
  expect(() => buffer.register("github", () => {})).toThrow()
  dispose()
  const second: string[] = []
  buffer.register("github", value => { if (value) second.push(value.repositoryPath) })
  expect(second).toEqual(["D:/a"])
  buffer.publish({ conversationId: "next", repositoryPath: "D:/b" })
  expect(second).toEqual(["D:/a", "D:/b"])
  expect(seen).toEqual(["D:/a"])
})

test("Host publishes visible-repository changes synchronously, including A -> B -> A", () => {
  const buffer = createActiveRepositoryBuffer()
  const events: string[] = []
  buffer.register("github", value => { if (value) events.push(value.repositoryPath) })
  expect(buffer.publish({ conversationId: "a", repositoryPath: "D:/repo-a" })).toBe(true)
  expect(buffer.publish({ conversationId: "b", repositoryPath: "D:/repo-b" })).toBe(true)
  expect(buffer.publish({ conversationId: "a2", repositoryPath: "D:/repo-a" })).toBe(true)
  expect(events).toEqual(["D:/repo-a", "D:/repo-b", "D:/repo-a"])
  expect(buffer.current()?.conversationId).toBe("a2")
})

test("Changing chats within one repo updates snapshot but does not refresh plugins", () => {
  const buffer = createActiveRepositoryBuffer()
  const notifications: string[] = []
  buffer.register("github", value => { if (value) notifications.push(value.repositoryPath) })
  buffer.publish({ conversationId: "a", repositoryPath: "D:\\Repo-A\\" })
  buffer.publish({ conversationId: "b", repositoryPath: "d:/repo-a" })
  expect(notifications).toHaveLength(1)
  expect(buffer.current()?.conversationId).toBe("b")
})

test("A retained plugin may react to buffer changes without a Host lifecycle call", () => {
  const buffer = createActiveRepositoryBuffer()
  const received: string[] = []
  const dispose = buffer.register("github", value => { if (value) received.push(value.repositoryPath) })
  buffer.publish({ conversationId: "a", repositoryPath: "D:/repo-a" })
  buffer.publish({ conversationId: "b", repositoryPath: "D:/repo-b" })
  expect(received).toEqual(["D:/repo-a", "D:/repo-b"])
  dispose()
  buffer.publish({ conversationId: "c", repositoryPath: "D:/repo-c" })
  expect(received).toEqual(["D:/repo-a", "D:/repo-b"])
})

test("Host selects from its catalog without network calls and replays the latest snapshot", () => {
  const buffer = createActiveRepositoryBuffer()
  const seen: (string | null)[] = []
  buffer.register("github", value => seen.push(value?.repositoryPath ?? null))
  buffer.replaceCatalog([{id:"a",repositoryPath:"D:/a"},{id:"a2",repositoryPath:"D:/a"},{id:"b",repositoryPath:"D:/b"}])
  expect(buffer.select("a")).toBe(true)
  expect(buffer.select("a2")).toBe(true)
  expect(buffer.select("b")).toBe(true)
  expect(seen).toEqual(["D:/a","D:/b"])
  const late: (string | null)[] = []
  buffer.register("open-file", value => late.push(value?.repositoryPath ?? null))
  expect(late).toEqual(["D:/b"])
  buffer.replaceCatalog([{id:"b",repositoryPath:"D:/moved"}])
  expect(seen).toEqual(["D:/a","D:/b","D:/moved"])
  expect(late).toEqual(["D:/b","D:/moved"])
  buffer.replaceCatalog([])
  expect(buffer.current()).toBeNull()
  expect(late.at(-1)).toBeNull()
})

test("Missing promotion link resolves only current selection; late snapshot cannot regress catalog", () => {
  const buffer = createActiveRepositoryBuffer()
  buffer.replaceCatalog([{id:"a",repositoryPath:"D:/a"}],["D:/a","D:/draft"])
  buffer.select("a")
  const old = buffer.catalogRevision()
  expect(buffer.select("pending")).toBe(false)
  expect(buffer.current()).toBeNull()
  buffer.select("a")
  buffer.replaceCatalog([{id:"pending",repositoryPath:"D:/draft"},{id:"a",repositoryPath:"D:/a"}])
  expect(buffer.current()?.conversationId).toBe("a")
  expect(buffer.replaceCatalog([],[],old)).toBe(false)
  expect(buffer.selectDraft("D:/draft")).toBe(true)
  expect(buffer.current()).toEqual({conversationId:null,repositoryPath:"D:/draft"})
  expect(buffer.select("pending")).toBe(true)
  expect(buffer.current()?.conversationId).toBe("pending")
  expect(buffer.selectDraft("D:/unknown")).toBe(false)
  expect(buffer.current()).toBeNull()
})

test("Draft promotion within the same repo does not remount subscribers", () => {
  const buffer = createActiveRepositoryBuffer()
  const seen: unknown[] = []
  buffer.rememberRepository("D:/new")
  buffer.register("terminal", value => seen.push(value))
  expect(buffer.selectDraft("D:/new")).toBe(true)
  buffer.replaceCatalog([{id:"new",repositoryPath:"D:/new"}],["D:/new"])
  expect(buffer.select("new")).toBe(true)
  expect(seen).toHaveLength(1)
  buffer.clear()
  expect(seen.at(-1)).toBeNull()
})

test("A broken extension cannot prevent another extension from receiving selection", () => {
  const errors: unknown[] = []
  const buffer = createActiveRepositoryBuffer(cause => errors.push(cause))
  buffer.register("broken", () => { throw Error("broken consumer") })
  const seen: unknown[] = []
  buffer.register("terminal", value => seen.push(value))
  buffer.replaceCatalog([{id:"a",repositoryPath:"D:/a"}])
  expect(buffer.select("a")).toBe(true)
  expect(seen).toEqual([{conversationId:"a",repositoryPath:"D:/a"}])
  expect(errors).toHaveLength(1)
  expect(() => buffer.register("late", () => { throw Error("mount failed") })).toThrow()
  expect(() => buffer.register("late", () => {})).not.toThrow()
})
