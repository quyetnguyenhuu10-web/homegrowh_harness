import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = fileURLToPath(new URL("..", import.meta.url))
function npm(args, cwd) {
  assert.ok(process.env.npm_execpath, "Run this suite with npm test")
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, encoding: "utf8", windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

test("real tarball installs offline and runs/types without React, DOM, Host or repository source", async () => {
  const fixture = await mkdtemp(resolve(root, ".consumer-"))
  try {
    const packed = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", fixture], root))[0]
    assert.ok(packed.files.every(file => !file.path.startsWith("src/") && !file.path.includes("node_modules/")))
    await writeFile(resolve(fixture, "package.json"), JSON.stringify({ name: "independent-chat-client", private: true,
      type: "module", dependencies: { "@hh/chat-client": "file:./" + packed.filename } }))
    npm(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", resolve(fixture, ".cache")], fixture)
    await writeFile(resolve(fixture, "consumer.mjs"), `
import { createChatClientState, createChatSendOwner, createResyncController, createHistoryReadiness, composerAvailability } from "@hh/chat-client"
import { createChatClientState as stateDirect } from "@hh/chat-client/state"
import { createChatSendOwner as sendDirect } from "@hh/chat-client/send"
import { createResyncController as resyncDirect } from "@hh/chat-client/resync"
import { createHistoryReadiness as historyDirect } from "@hh/chat-client/history"
import { composerAvailability as composerDirect } from "@hh/chat-client/composer"
if (createChatClientState !== stateDirect || createChatSendOwner !== sendDirect
  || createResyncController !== resyncDirect || createHistoryReadiness !== historyDirect
  || composerAvailability !== composerDirect) throw Error("SDK subpaths differ from root exports")
const memory = new Map()
const owner = createChatSendOwner({getItem:key=>memory.get(key)??null,setItem:(key,value)=>memory.set(key,value)},()=>{})
owner.begin({type:"send",id:"s",conversationId:"a",text:"hello",items:{}})
owner.terminal("a","s","completed")
if ([...memory.values()][0] !== "[]" || createHistoryReadiness().waitingFor("v")) throw Error("broken headless client")
console.log("standalone-chat-client-ok")
`)
    const consumer = spawnSync(process.execPath, [resolve(fixture, "consumer.mjs")], { cwd: fixture, encoding: "utf8" })
    assert.equal(consumer.status, 0, consumer.stdout + consumer.stderr)
    assert.match(consumer.stdout, /standalone-chat-client-ok/)
    await writeFile(resolve(fixture, "consumer.ts"), `
import { createChatSendOwner } from "@hh/chat-client/send"
import { createChatClientState } from "@hh/chat-client/state"
import { createResyncController } from "@hh/chat-client/resync"
import { createHistoryReadiness } from "@hh/chat-client/history"
import { composerAvailability } from "@hh/chat-client/composer"
import type { ChatInput, RecoveryStorage } from "@hh/chat-client/types"
const storage: RecoveryStorage = {getItem:()=>null,setItem(){}}
const input: ChatInput = {type:"send",id:"s",conversationId:"a",text:"hello",items:{}}
createChatSendOwner(storage,()=>{}).begin({...input,conversationId:"a"})
const current = composerAvailability(false,true)
if (!current.canSend || !current.canCancel) throw Error("Composer export broken")
createHistoryReadiness().reset()
void createChatClientState
void createResyncController
`)
    await writeFile(resolve(fixture, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext",
      moduleResolution: "NodeNext", strict: true, lib: ["ES2022"], types: [], noEmit: true }, include: ["consumer.ts"] }))
    const compiler = spawnSync(process.execPath, [resolve(root, "node_modules/typescript/bin/tsc"), "-p", resolve(fixture, "tsconfig.json")],
      { cwd: fixture, encoding: "utf8" })
    assert.equal(compiler.status, 0, compiler.stdout + compiler.stderr)
    const manifest = JSON.parse(await readFile(resolve(fixture, "node_modules/@hh/chat-client/package.json"), "utf8"))
    assert.deepEqual(manifest.dependencies ?? {}, {})
  } finally { await rm(fixture, { recursive: true, force: true }) }
})

test("SDK source is TypeScript-only, closed over its own files and free of platform/UI imports", async () => {
  const source = resolve(root, "src")
  async function scan(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = resolve(directory, entry.name)
      if (entry.isDirectory()) { await scan(file); continue }
      assert.match(entry.name, /\.ts$/)
      const text = await readFile(file, "utf8")
      assert.doesNotMatch(text, /\b(?:window|document|localStorage)\s*\.|\bnew\s+(?:EventSource|XMLHttpRequest)\b|node:|@hh\//)
      for (const match of text.matchAll(/(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)) {
        assert.ok(match[1].startsWith("."), `${file}: ${match[1]}`)
        assert.ok(!relative(source, resolve(dirname(file), match[1])).startsWith(".."), `${file}: ${match[1]}`)
      }
    }
  }
  await scan(source)
})
