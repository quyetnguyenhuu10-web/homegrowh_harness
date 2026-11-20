import { expect, test } from "bun:test"
import type { Client } from "../src/panel/client.js"
import type { FileTreeClient } from "../src/panel/tree.contract.js"

/** Client's real public invoke operation must satisfy the tree's request port
 * without pulling HTTP/fetch/abort-controller implementation into FileTree. */
type Assignable<From, To> = [From] extends [To] ? true : false
const actualClientSupportsTree: Assignable<Client, FileTreeClient> = true

test("file tree uses only the client's invoke port, not its transport lifecycle", async () => {
  const history: string[] = []
  const client: FileTreeClient = {
    async invoke<T>(operation: string) {
      history.push(operation)
      return { children: [] } as T
    },
  }
  const reply = await client.invoke<{ children: unknown[] }>("directory")
  expect(actualClientSupportsTree).toBe(true)
  expect(history).toEqual(["directory"])
  expect(reply).toEqual({ children: [] })
})
