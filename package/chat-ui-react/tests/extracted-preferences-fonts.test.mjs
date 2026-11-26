import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createUploadedFontLibrary } from "@hh/chat-ui-react/uploaded-fonts"

test("preferences reach the same SDK stores and preserve absent-snapshot behavior", () => {
  // Existing locale JSON imports require the browser/Bun loader used by the UI SDK.
  const result = spawnSync("bun", ["-e", `
    import assert from "node:assert/strict"
    import { applyUiPreferencesSnapshot } from "@hh/chat-ui-react/preferences"
import { getLocale } from "@hh/chat-ui-react/locale"
import { DEFAULT_TEXT_APPEARANCE, getTextAppearance, getTodoListVisible, getThinkingVisible,
  getUserBubbleColor, getWebKeywordColor } from "@hh/chat-ui-react/appearance"
  const retries = []
  const textAppearance = { ...DEFAULT_TEXT_APPEARANCE, ai: { fontFamily: "Test", color: "#123456" } }
  applyUiPreferencesSnapshot({ locale: "en", showTodoList: false, showThinking: false,
    userBubbleColor: "#abcdef", webKeywordColor: "#112233", textAppearance, maxRequestRetries: 2 }, n => retries.push(n))
  assert.equal(getLocale(), "en")
  assert.equal(getTodoListVisible(), false)
  assert.equal(getThinkingVisible(), false)
  assert.equal(getUserBubbleColor(), "#ABCDEF")
  assert.equal(getWebKeywordColor(), "#112233")
  assert.deepEqual(getTextAppearance(), textAppearance)
  applyUiPreferencesSnapshot(undefined, n => retries.push(n))
  assert.deepEqual(retries, [2])
  assert.deepEqual(getTextAppearance(), DEFAULT_TEXT_APPEARANCE)
  assert.equal(getWebKeywordColor(), "")
  assert.equal(getThinkingVisible(), false)
  `], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 30000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test("FontFace restoration, decode-before-persist and disposal preserve caller ownership", async () => {
  const font = { id: "one", family: "HHFont_one", name: "one.ttf", format: "ttf", size: 1 }
  let saved = [font], failDecode = false, uploads = 0
  const faces = new Set()
  const original = Error("bad font")
  const environment = {
    create(family) { return { family, async load() { if (failDecode) throw original; return this } } },
    add(face) { faces.add(face) }, remove(face) { faces.delete(face) }
  }
  const transport = {
    async listFonts() { return saved },
    async fontBytes() { return new ArrayBuffer(1) },
    async uploadFont() { uploads++; return font },
    async removeFont() { saved = []; return saved }
  }
  const error = (operation, message, data = []) => ({ source: "fixture", operation, type: "error", message, data, causes: [] })
  const lib = createUploadedFontLibrary(transport, environment,
    (cause, context) => ({ cause, context }), error, "fixture")
  await lib.restore()
  await lib.restore()
  assert.equal(faces.size, 1)
  assert.ok(Object.isFrozen(lib.snapshot()))
  failDecode = true
  await assert.rejects(lib.upload(new File(["x"], "bad.ttf")), e => e.cause === original && e.context.source === "fixture")
  assert.equal(uploads, 0)
  await lib.remove("one")
  assert.equal(faces.size, 0)
  failDecode = false
  await lib.upload(new File(["x"], "one.ttf"))
  assert.equal(uploads, 1)
  assert.equal(faces.size, 1)
  lib.dispose()
  assert.equal(faces.size, 0)
  await assert.rejects(lib.restore(), e => e.type === "state_error")
})
