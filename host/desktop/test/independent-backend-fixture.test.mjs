import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { splitConversationStorage } from "../../../scripts/migrations/split_conversations.mjs"
import { startIndependentBackendFixture } from "../scripts/independent-backend-fixture.mjs"

const root = fileURLToPath(new URL("../../..", import.meta.url))
test("independent smoke harness starts Root and Chat before Desktop, then cleans them up", {
  timeout: 60000,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "hh-external-desktop-fixture-"))
  const repository = join(temp, "repo")
  const databaseRoot = join(temp, "db")
  const workspaceRoot = join(temp, "workspace")
  let fixture
  try {
    await mkdir(repository)
    await splitConversationStorage({ legacyRoot: join(temp, "no-legacy-source"),
      conversationRoot: databaseRoot, workspaceRoot, apply: true })
    fixture = await startIndependentBackendFixture({ root, repository, databaseRoot, workspaceRoot })
    assert.match(fixture.chatModelUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1\/models$/)
    assert.equal(fixture.grant, undefined)
    const renderer = new URL("/chat/index.html", fixture.chatModelUrl)
    const page = await fetch(renderer, { signal: AbortSignal.timeout(10000) })
    assert.equal(page.status, 200)
    assert.match(await page.text(), /surface\.boot\.js/)
    const workspace = await fetch(new URL("./api", renderer), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "bootstrap" } }),
      signal: AbortSignal.timeout(10000),
    }).then(reply => reply.json())
    assert.equal(workspace.error, null, JSON.stringify(workspace.error))
    assert.equal(workspace.value.conversations[0].repositoryPath, repository)
    const models = await fetch(fixture.chatModelUrl, {
      method: "POST", headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ request: { method: "models_refresh" } }),
      signal: AbortSignal.timeout(10000),
    })
    assert.equal(models.status, 200)
    assert.equal((await models.json()).error, null)
  } finally {
    await fixture?.close()
    await rm(temp, { recursive: true, force: true })
  }
})
