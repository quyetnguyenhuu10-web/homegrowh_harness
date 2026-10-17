import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { readArgs } from "../src/cli-args.js"

test("CLI argument leaf keeps workspace, conversation and credential framing", () => {
  const parsed = readArgs([
    "--workspace", ".", "--conversation=conversation-42",
    "--credentials", "first,token-one; second,token-two",
  ])
  expect(parsed.workspace).toBe(resolve("."))
  expect(parsed.conversation).toBe("conversation-42")
  expect(parsed.credentials.map((entry) => entry.signature)).toEqual(["first", "second"])
  expect(parsed.credentials.map((entry) => entry.rawApiKey.toString("utf8"))).toEqual(["token-one", "token-two"])
  for (const credential of parsed.credentials) credential.rawApiKey.fill(0)
})

test("CLI argument leaf preserves structured validation errors", () => {
  for (const args of [
    ["--workspace", "."],
    ["--conversation", "new"],
    ["--workspace", ".", "--conversation", "new", "--credentials", "not-a-pair"],
    ["--workspace", ".", "--conversation", "new", "--credentials="],
  ]) {
    try {
      readArgs(args)
      throw new Error("missing validation error")
    } catch (error) {
      expect(error).toMatchObject({
        source: "host_cli", type: "validation_error", causes: [],
      })
    }
  }
})
