import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { saveTerminalResult, readTerminalStream } from "../dist/store_api.database.support_public.js"

test("ANSI bytes are durable, command-scoped, and completion seals only its own command", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-terminal-stream-"))
  try {
    const file = "conversation.db"
    const chunks = [Buffer.from("\x1b[31mERROR\r"), Buffer.from("\x1b[32mOK\x1b[0m\n")]
    assert.deepEqual(await readTerminalStream(directory, file, "term-a", 1), {
      ansiBase64: "", completed: false,
    })
    await saveTerminalResult(directory, file, "term-a", 1, Buffer.concat(chunks).toString("base64"))
    await saveTerminalResult(directory, file, "term-a", 2, Buffer.from("SECOND").toString("base64"))
    assert.deepEqual(await readTerminalStream(directory, file, "term-a", 1), {
      ansiBase64: Buffer.concat(chunks).toString("base64"), completed: true,
    })
    assert.deepEqual(await readTerminalStream(directory, file, "term-a", 2), {
      ansiBase64: Buffer.from("SECOND").toString("base64"), completed: true,
    })
    assert.deepEqual(await readTerminalStream(directory, file, "term-b", 1), {
      ansiBase64: "", completed: false,
    })
    await assert.rejects(saveTerminalResult(directory, file, "term-a", 1, "WA=="), /already completed/)
    await assert.rejects(saveTerminalResult(directory, file, "term-a", 3, "invalid!!!"), /Invalid/)
    assert.equal(Buffer.from((await readTerminalStream(directory, file, "term-a", 1)).ansiBase64, "base64")
      .equals(Buffer.concat(chunks)), true)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
