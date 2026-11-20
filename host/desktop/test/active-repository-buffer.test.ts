import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createActiveRepositoryBuffer } from "../src/active_repository_buffer.owner.js"

test("active repository buffer works in Electron sandboxed preload without Node builtins", () => {
  const source = readFileSync(new URL("../src/active_repository_buffer.owner.ts", import.meta.url), "utf8")
  expect(source).not.toMatch(/(?:from|require\()\s*["']node:/)
  expect(source).not.toContain("process.platform")
})

test("active repo emits only on repository change, never on conversation switch in same repo", () => {
  const buffer = createActiveRepositoryBuffer()
  const seen: string[] = []
  const dispose = buffer.register("github", value => seen.push(value.repositoryPath))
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
  const dispose = buffer.register("github", value => seen.push(value.repositoryPath))
  expect(seen).toEqual(["D:/a"])
  expect(() => buffer.register("github", () => {})).toThrow()
  dispose()
  const second: string[] = []
  buffer.register("github", value => second.push(value.repositoryPath))
  expect(second).toEqual(["D:/a"])
  buffer.publish({ conversationId: "next", repositoryPath: "D:/b" })
  expect(second).toEqual(["D:/a", "D:/b"])
  expect(seen).toEqual(["D:/a"])
})

test("Host publishes visible-repository changes synchronously, including A -> B -> A", () => {
  const buffer = createActiveRepositoryBuffer()
  const events: string[] = []
  buffer.register("github", value => events.push(value.repositoryPath))
  expect(buffer.publish({ conversationId: "a", repositoryPath: "D:/repo-a" })).toBe(true)
  expect(buffer.publish({ conversationId: "b", repositoryPath: "D:/repo-b" })).toBe(true)
  expect(buffer.publish({ conversationId: "a2", repositoryPath: "D:/repo-a" })).toBe(true)
  expect(events).toEqual(["D:/repo-a", "D:/repo-b", "D:/repo-a"])
  expect(buffer.current()?.conversationId).toBe("a2")
})

test("Changing chats within one repo updates snapshot but does not refresh plugins", () => {
  const buffer = createActiveRepositoryBuffer()
  const notifications: string[] = []
  buffer.register("github", value => notifications.push(value.repositoryPath))
  buffer.publish({ conversationId: "a", repositoryPath: "D:\\Repo-A\\" })
  buffer.publish({ conversationId: "b", repositoryPath: "d:/repo-a" })
  expect(notifications).toHaveLength(1)
  expect(buffer.current()?.conversationId).toBe("b")
})

test("A retained plugin may react to buffer changes without a Host lifecycle call", () => {
  const buffer = createActiveRepositoryBuffer()
  const received: string[] = []
  const dispose = buffer.register("github", value => received.push(value.repositoryPath))
  buffer.publish({ conversationId: "a", repositoryPath: "D:/repo-a" })
  buffer.publish({ conversationId: "b", repositoryPath: "D:/repo-b" })
  expect(received).toEqual(["D:/repo-a", "D:/repo-b"])
  dispose()
  buffer.publish({ conversationId: "c", repositoryPath: "D:/repo-c" })
  expect(received).toEqual(["D:/repo-a", "D:/repo-b"])
})
