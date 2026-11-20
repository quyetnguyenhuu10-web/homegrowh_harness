import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile, readFile, readdir, lstat } from "node:fs/promises"
import path, { dirname, relative, resolve, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = fileURLToPath(new URL("..", import.meta.url))
function isOutsideSourceTree(source, consumer, paths = path) {
  const location = paths.relative(source, consumer)
  // Windows returns an absolute path for another drive or UNC share.
  // Match the parent segment exactly: an in-tree '..consumer' is not outside.
  return location === ".." || location.startsWith(`..${paths.sep}`) || paths.isAbsolute(location)
}
function npm(args, cwd) {
  assert.ok(process.env.npm_execpath, "Run this suite with npm test")
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, encoding: "utf8", windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}
function run(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8", windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

test("consumer isolation accepts Windows cross-drive paths but rejects the source tree on every platform", () => {
  const windows = String.raw`D:\project\sdk`
  for (const consumer of [String.raw`C:\Users\test\Temp\consumer`, String.raw`D:\project\consumer`,
    String.raw`D:\project`, String.raw`\\server\share\consumer`])
    assert.equal(isOutsideSourceTree(windows, consumer, path.win32), true, consumer)
  for (const consumer of [windows, String.raw`D:\PROJECT\SDK`, String.raw`D:\project\sdk\consumer`,
    String.raw`D:\project\sdk\..consumer`])
    assert.equal(isOutsideSourceTree(windows, consumer, path.win32), false, consumer)
  for (const consumer of ["/tmp/consumer", "/project/consumer", "/project"])
    assert.equal(isOutsideSourceTree("/project/sdk", consumer, path.posix), true, consumer)
  for (const consumer of ["/project/sdk", "/project/sdk/consumer", "/project/sdk/..consumer"])
    assert.equal(isOutsideSourceTree("/project/sdk", consumer, path.posix), false, consumer)
})

test("real tarball installs offline with an empty cache and runs without source/ancestor node_modules access", async () => {
  const fixture = await mkdtemp(join(process.env.HH_TIMELINE_CONSUMER_ROOT ?? tmpdir(), "timeline-consumer-"))
  try {
    assert.ok(isOutsideSourceTree(root, fixture), "Consumer must be outside the SDK source tree")
    const packed = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", fixture], root))[0]
    assert.ok(packed.files.every(file => /^(?:dist\/|README\.md$|package\.json$)/.test(file.path)))
    await writeFile(resolve(fixture, "package.json"), JSON.stringify({ name: "independent-timeline-consumer", private: true,
      type: "module", dependencies: { "@hh/conversation-timeline": "file:./" + packed.filename } }))
    npm(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", resolve(fixture, ".empty-cache")], fixture)
    assert.equal((await lstat(resolve(fixture, "node_modules/@hh/conversation-timeline"))).isSymbolicLink(), false)
    await writeFile(resolve(fixture, "consumer.mjs"), `
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createConversationTimeline, createTimelineWindow, createTextTranscript } from "@hh/conversation-timeline"
await assert.rejects(readFile(${JSON.stringify(resolve(root, "src/index.ts"))}, "utf8"), {code:"ERR_ACCESS_DENIED"})
const timeline = createConversationTimeline()
timeline.restoreRows([{id:"old",content:"saved"}])
timeline.begin("run"); timeline.remember({id:"answer",content:"live"})
timeline.restoreRows([{id:"answer",content:"stale"}])
assert.equal(timeline.get("answer").content,"live")
assert.equal(timeline.handoff("run"),undefined)
const cursor = createTimelineWindow({pageSize:1,maxRows:2})
assert.deepEqual(cursor.open(timeline.rows()).mutations[1].items.map(row=>row.id),["answer"])
const text = createTextTranscript({rowId:i=>JSON.stringify([i.conversationId,i.sendId,i.streamId,i.channel])})
text.delta({conversationId:"c",sendId:"s",streamId:"t",timestampMs:1,sequence:0,fragments:[{channel:"content",text:"hello"}]})
assert.equal(text.rows()[0].content,"hello")
await assert.rejects(import("@hh/conversation-timeline/src/timeline.public.ts"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"})
await assert.rejects(import("@hh/conversation-timeline/dist/timeline.public.js"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"})
console.log("isolated-timeline-ok")
`)
    const permission = Number(process.versions.node.split(".")[0]) >= 23 ? "--permission" : "--experimental-permission"
    // The runtime cannot read repository source or any ancestor node_modules,
    // even when a sandbox places its OS temp directory beneath the repository.
    assert.match(run([permission, `--allow-fs-read=${fixture}`, resolve(fixture, "consumer.mjs")], fixture), /isolated-timeline-ok/)
    await writeFile(resolve(fixture, "consumer.ts"), `
import { createConversationTimeline, createTimelineWindow, createTextTranscript, type TimelineRow, type TimelineError } from "@hh/conversation-timeline"
type Row = TimelineRow & {id:string;content:string;payload?:{nested:number[]}}
const timeline = createConversationTimeline<Row>()
timeline.begin("send"); timeline.remember({id:"row",content:"hello"})
const cursor = createTimelineWindow<Row>({pageSize:1,maxRows:2})
cursor.open(timeline.rows()); timeline.handoff("send")
const transcript = createTextTranscript({rowId:i=>JSON.stringify([i.conversationId,i.sendId,i.streamId,i.channel])})
transcript.finish(0)
const error: TimelineError = {source:"caller",operation:"test",type:"test",message:"test",data:[],causes:[]}
void error
`)
    const compiler = resolve(root, "node_modules/typescript/bin/tsc")
    for (const mode of ["NodeNext", "Bundler"]) {
      await writeFile(resolve(fixture, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022",
        module: mode === "Bundler" ? "ESNext" : "NodeNext", moduleResolution: mode,
        strict: true, lib: ["ES2022"], types: [], noEmit: true }, include: ["consumer.ts"] }))
      run([compiler, "-p", resolve(fixture, "tsconfig.json")], fixture)
    }
    const manifest = JSON.parse(await readFile(resolve(fixture, "node_modules/@hh/conversation-timeline/package.json"), "utf8"))
    assert.deepEqual(manifest.dependencies ?? {}, {})
    assert.deepEqual(manifest.peerDependencies ?? {}, {})
  } finally { await rm(fixture, { recursive: true, force: true }) }
})

test("SDK source is closed over its own TypeScript modules and has no app/platform/scheduling dependencies", async () => {
  const source = resolve(root, "src")
  async function scan(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = resolve(directory, entry.name)
      if (entry.isDirectory()) { await scan(file); continue }
      assert.match(entry.name, /\.ts$/)
      const text = await readFile(file, "utf8")
      assert.doesNotMatch(text, /\b(?:window|document|localStorage)\s*\.|node:|@hh\/|\b(?:fetch|setTimeout|setInterval)\s*\(/)
      for (const match of text.matchAll(/(?:from\s*|import\s*\(|import\s*)["']([^"']+)["']/g)) {
        assert.ok(match[1].startsWith("."), `${file}: ${match[1]}`)
        assert.ok(!relative(source, resolve(dirname(file), match[1])).startsWith(".."))
      }
    }
  }
  await scan(source)
  const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
  assert.deepEqual(manifest.dependencies ?? {}, {})
  assert.deepEqual(manifest.peerDependencies ?? {}, {})
  for (const hook of ["preinstall", "install", "postinstall", "prepare"])
    assert.equal(manifest.scripts[hook], undefined)
})
