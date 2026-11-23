import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createUiState } from "../src/backend/ui_state.ts"

test("UI preference writes preserve unknown persisted JSON fields without validating their contents", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-ui-state-legacy-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, "tmp")
  const path = join(directory, "chat-workspace-ui.json")
  await mkdir(directory)
  const unknown = { entries: [{ id: "legacy", payload: { enabled: true } }], version: 3 }
  const raw = {
    collapsedRepositories: ["repo-one", 4],
    recentConversationId: "../invalid",
    preferences: { locale: "en", showTodoList: true, showThinking: true,
      userBubbleColor: "#123456", maxRequestRetries: 2 },
    customFonts: [{ legacy: "unvalidated metadata remains intact" }],
    futureOwner: unknown,
  }
  await writeFile(path, JSON.stringify(raw), "utf8")
  const state = await createUiState(root, () => false)
  assert.deepEqual(state.collapsed(), ["repo-one"])
  assert.equal(state.conversation(), undefined, "invalid known fields stay sanitized")
  await state.setPreferences({ locale: "vi", showTodoList: false, showThinking: true,
    userBubbleColor: "#ABCDEF", maxRequestRetries: 1 })
  await state.setCollapsed(["repo-two"])
  const saved = JSON.parse(await readFile(path, "utf8"))
  assert.deepEqual(saved.customFonts, raw.customFonts,
    "private owner can migrate legacy metadata after an unrelated UI preference write")
  assert.deepEqual(saved.futureOwner, unknown)
  assert.equal(Object.hasOwn(saved, "recentConversationId"), false)
  assert.deepEqual(saved.collapsedRepositories, ["repo-two"])
  assert.equal(saved.preferences.locale, "vi")
})
