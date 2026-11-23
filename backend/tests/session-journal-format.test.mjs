import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { encodeJournal, decodeJournal } from "../dist/session_journal_codec.mjs"
import { readSessionJournals, writeSessionJournal, journalPath }
  from "../dist/session_commit_journal.mjs"
import { normalize_error } from "@hh/error-contract"

function record(id = "session-one") {
  const recursive = { phase: "running", message: "original" }
  recursive.self = recursive
  const sparse = new Array(3)
  sparse[1] = undefined
  return { version: 1, owner: "owner", runId: id, createdAtMs: 123,
    events: [
      { kind: "event", sequence: 1n, timestamp_ms: 2n, source: "sessions_v2",
        data: { recursive, bytes: Uint8Array.from([1, 2, 255]), sparse,
          utf8: "Thông điệp vẫn nguyên vẹn", map: new Map([["id", 9n]]),
          tokens: [NaN, Infinity, -0] } },
      { kind: "event", sequence: 2n, source: "provider",
        data: { raw: Array.from({ length: 500 }, (_, index) => `result-${index}: ${"x".repeat(2500)}`).join(";") } },
    ], terminalFrames: [{ streamId: "stream-1", cursor: 1,
      frame: { conversationId: "owner", terminalId: "term-1", commandId: 1,
        bytesBase64: Buffer.from("terminal").toString("base64"), kind: "output" } }],
  }
}
function verify(value) {
  assert.equal(value.events[0].sequence, 1n)
  assert.equal(value.events[0].data.recursive.self, value.events[0].data.recursive)
  assert.deepEqual([...value.events[0].data.bytes], [1, 2, 255])
  assert.equal(value.events[0].data.sparse.length, 3)
  assert.equal(Object.hasOwn(value.events[0].data.sparse, 0), false)
  assert.equal(Object.hasOwn(value.events[0].data.sparse, 1), true)
  assert.equal(value.events[0].data.map.get("id"), 9n)
  assert(Number.isNaN(value.events[0].data.tokens[0]))
  assert.equal(value.events[0].data.tokens[1], Infinity)
  assert(Object.is(value.events[0].data.tokens[2], -0))
  assert.equal(value.events[0].data.utf8, "Thông điệp vẫn nguyên vẹn")
}

test("portable journal round-trip supports native BigInt, bytes, cycles and >1 MB records", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hh-journal-portable-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = record()
  const encoded = encodeJournal(src)
  assert(encoded.length > 1_000_000)
  verify(decodeJournal(encoded))
  await writeSessionJournal(dir, src, normalize_error)
  const records = await readSessionJournals(dir, "owner")
  assert.equal(records.length, 1)
  verify(records[0])
  const onDisk = await readFile(journalPath(dir, "session-one"))
  assert.deepEqual(onDisk, encoded)
  const invalid = Buffer.from(onDisk)
  invalid[invalid.length - 2] ^= 1
  assert.throws(() => decodeJournal(invalid), /checksum mismatch/)
  await assert.rejects(writeSessionJournal(dir, record(), normalize_error), error => {
    assert.equal(error.data.some(item => item.code === "EEXIST" && item.syscall === "link"), true)
    return true
  }, "no writer may replace an existing durable receipt")
  assert.deepEqual(await readFile(journalPath(dir, "session-one")), onDisk,
    "an attempted duplicate write must not change the original")
})

test("legacy V8 journal stays intact if a runtime cannot decode it", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hh-journal-preserve-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = record("legacy")
  await writeSessionJournal(dir, src, normalize_error)
  const path = journalPath(dir, "legacy")
  const bad = Buffer.from("unreadable Bun V8 payload from previous process")
  await writeFile(path, bad)
  const failures = []
  const entries = await readSessionJournals(dir, "owner", (error, filename) => failures.push({ error, filename }))
  assert.deepEqual(entries, [])
  assert.equal(failures.length, 1)
  assert.deepEqual(await readFile(path), bad, "unreadable data must never be discarded")
})

test("journal written by Bun is readable by Node (and vice versa)", async t => {
  const bun = spawnSync("bun", ["--version"], { encoding: "utf8" })
  if (bun.error || bun.status !== 0) return t.skip("Bun is not installed")
  const dir = await mkdtemp(join(tmpdir(), "hh-journal-cross-runtime-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = record("node-wrote")
  await writeSessionJournal(dir, src, normalize_error)
  const modulePath = new URL("../dist/session_commit_journal.mjs", import.meta.url).href
  const code = `const {readSessionJournals,writeSessionJournal}=await import(${JSON.stringify(modulePath)});
    const {normalize_error}=await import("@hh/error-contract");
    const [directory]=process.argv.slice(1);
    const rows=await readSessionJournals(directory,"owner");
    if(rows.length!==1||rows[0].events[0].sequence!==1n||rows[0].events[0].data.recursive.self!==rows[0].events[0].data.recursive) throw Error("Portable read failed");
    const next={...rows[0],runId:"bun-wrote"};
    await writeSessionJournal(directory,next,normalize_error);
    console.log("BUN_PORTABLE_PASS");`
  const result = spawnSync("bun", ["-e", code, dir], { encoding: "utf8", timeout: 30000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /BUN_PORTABLE_PASS/)
  const entries = await readSessionJournals(dir, "owner")
  assert.equal(entries.length, 2)
  entries.forEach(verify)
  assert.deepEqual((await readdir(join(dir, ".pending-session-commits")))
    .filter(name => name.endsWith(".session")).length, 2)
})
