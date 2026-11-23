import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { test } from "node:test"

const repository = resolve(import.meta.dirname, "../..")
const hostFile = join(repository, "backend/src/backend/host.public.ts")
const { transform } = createRequire(join(repository, "host/desktop/package.json"))("esbuild")
const hostSource = await readFile(hostFile, "utf8")
function declaration(name) {
  const signature = new RegExp(`export (?:async )?function ${name}\\([\\s\\S]*?\\): (?:Promise<unknown>|void) \\{`)
  const found = signature.exec(hostSource)
  assert.ok(found, `Missing Root terminal routing function ${name}`)
  const start = found.index
  let depth = 1
  for (let i = start + found[0].length; i < hostSource.length; i++) {
    if (hostSource[i] === "{") depth++
    if (hostSource[i] === "}" && --depth === 0) return hostSource.slice(start, i + 1)
  }
  assert.fail(`Unclosed Root terminal routing function ${name}`)
}
// Exercise the actual authored functions without running Host's bootstrap-only
// module initializers (which resolve model JSON relative to import.meta.url).
const isolated = [
  'const object = value => value !== null && typeof value === "object" && !Array.isArray(value);',
  'const error = (operation, message) => ({ source: "desktop", operation, type: "state_error", message, data: [], causes: [] });',
  declaration("routeRootTerminalControl"),
  declaration("requireRootTerminalStopped"),
].join("\n")
const javascript = (await transform(isolated, {
  loader: "ts", format: "esm", target: "es2022",
})).code
const { routeRootTerminalControl, requireRootTerminalStopped } =
  await import("data:text/javascript;base64," + Buffer.from(javascript).toString("base64"))

test("Root forwards exact authenticated finish_early command to Chat without selecting network or local pipe", async () => {
  const sent = []
  const remote = { async call(operation, args) {
    sent.push({ operation, args })
    return { status: "stopped_by_user" }
  } }
  const input = { conversationId: "c1", sendId: "s1",
    plan: { operation: "terminal_command", action: "finish_early",
      terminalId: "term-a", message: "Stop it" } }
  const result = await routeRootTerminalControl(true, remote, input)
  assert.deepEqual(result, { status: "stopped_by_user" })
  assert.deepEqual(sent, [{ operation: "executor.terminal_command", args: input }])
  assert.equal(Object.hasOwn(sent[0].args, "network"), false)
  assert.equal(Object.hasOwn(sent[0].args, "policy"), false)
})

test("Root terminal shutdown transmits only conversation owner and original plan, and requires native ACK", async () => {
  const input = { conversationId: "c1", plan: { operation: "terminal_shutdown" } }
  const sent = []
  const value = await routeRootTerminalControl(true, { async call(op, args) {
    sent.push({ op, args })
    return { stopped: true }
  } }, input)
  assert.deepEqual(sent, [{ op: "executor.terminal_command", args: input }])
  assert.equal(Object.hasOwn(sent[0].args, "sendId"), false)
  assert.doesNotThrow(() => requireRootTerminalStopped(value, "delete_conversation"))
  assert.doesNotThrow(() => requireRootTerminalStopped(value, "close"))
  for (const invalid of [null, {}, { stopped: false }, { value: { stopped: true } }]) {
    assert.throws(() => requireRootTerminalStopped(invalid, "delete_conversation"),
      { operation: "delete_conversation" })
    assert.throws(() => requireRootTerminalStopped(invalid, "close"), { operation: "close" })
  }
})

test("Root fails closed on missing Chat capability or RPC error, never retries via local terminal", async () => {
  const input = { conversationId: "c1", plan: { operation: "terminal_shutdown" } }
  await assert.rejects(routeRootTerminalControl(true, undefined, input),
    { operation: "terminal_command" })
  const failure = { source: "chat_workspace", operation: "terminal_shutdown",
    type: "state_error", message: "Cannot shut down", data: [], causes: [] }
  await assert.rejects(routeRootTerminalControl(true,
    { call: async () => { throw failure } }, input), reason => reason === failure)
  assert.doesNotMatch(hostSource, /routeRootTerminalControl\([^)]*\blegacy\b/)
})

test("Root no-Workspace mode rejects terminal operations without opening a legacy Named Pipe", async () => {
  const input = { conversationId: "c1", plan: { operation: "terminal_shutdown" } }
  let called = 0
  await assert.rejects(routeRootTerminalControl(false,
    { call: () => { called++; throw Error("Chat must not be contacted") } }, input),
    { operation: "terminal_command" })
  assert.equal(called, 0)
})

test("Host retains native TerminalRun ownership gate and production runtime does not start Root PTY inbox", async () => {
  const host = hostSource
  const runtime = await readFile(join(repository, "backend/src/runtime.public.ts"), "utf8")
  assert.match(host, /active\.get\(owner\.id\) !== request\.sendId/)
  assert.match(host, /dispatcher\.ownsActiveTerminalRun\(owner\.id, request\.sendId, request\.toolCallId, request\.terminalId\)/)
  assert.match(host, /"terminal_finish_early", request\.sendId/)
  assert.doesNotMatch(host, /if \(!workspaceStore && terminal\) await dispatcher\.dispatchTerminal/)
  assert.doesNotMatch(host, /HubChannel\.connect|\bterminalCommand\(/)
  assert.doesNotMatch(runtime, /createTerminalDeltaInbox|\bHubChannel\.connect\(/)
})
