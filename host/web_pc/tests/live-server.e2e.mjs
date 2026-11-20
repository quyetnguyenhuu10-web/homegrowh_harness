import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"

const url = process.env.HH_WEB_E2E_URL
const repository = process.env.HH_WEB_E2E_REPO

test("real Web Host: single browser view, Node-owned multi, vendor catalog, CRUD, paging and SSE", {
  skip: !url || !repository ? "Start the isolated Web Host and provide HH_WEB_E2E_URL/HH_WEB_E2E_REPO" : false,
  timeout: 60_000,
}, async () => {
  const base = new URL(url)
  const api = new URL("./api", base)
  const eventsUrl = new URL("./events", base)
  const created = []
  const controller = new AbortController()
  const seen = []
  const stream = await fetch(eventsUrl, { signal: controller.signal })
  assert.equal(stream.status, 200)
  const reading = (async () => {
    const decoder = new TextDecoder()
    let text = ""
    try {
      for await (const chunk of stream.body) {
        text += decoder.decode(chunk, { stream: true })
        for (;;) {
          const boundary = text.indexOf("\n\n")
          if (boundary < 0) break
          const frame = text.slice(0, boundary); text = text.slice(boundary + 2)
          const json = frame.split("\n").filter(line => line.startsWith("data: "))
            .map(line => line.slice(6)).join("\n")
          if (json) seen.push(JSON.parse(json))
        }
      }
    } catch (cause) { if (!controller.signal.aborted) throw cause }
  })()

  const request = async (method, fields = {}) => {
    const response = await fetch(api, { method: "POST", headers: {
      "Content-Type": "application/json", Origin: base.origin,
    }, body: JSON.stringify({ request: { method, ...fields } }) })
    const payload = await response.json().catch(() => null)
    assert.equal(response.status, 200, `HTTP ${response.status} for ${method}: ${JSON.stringify(payload)}`)
    assert.equal(payload.error, null, JSON.stringify(payload.error))
    return payload.value
  }
  const opened = []
  try {
    const html = await fetch(base)
    assert.equal(html.status, 200)
    assert.match(await html.text(), /Harness Web/)

    const start = await request("bootstrap")
    assert.ok(Array.isArray(start.conversations))
    assert.ok(start.models.some(item => item.extension_id === "codex-gateway"))
    assert.ok(start.models.some(item => item.extension_id === "antigravity"))
    const repo = resolve(repository)

    const normal = await request("create", { repositoryPath: repo })
    created.push(normal.id)
    assert.equal(normal.repositoryPath.toLowerCase(), repo.toLowerCase())

    const codex = await request("web_vendor_create", {
      repositoryPath: repo, extensionId: "codex-gateway",
    })
    created.push(codex.id)
    assert.equal(codex.chat_vendor.extension_id, "codex-gateway")
    const antigravity = await request("web_vendor_create", {
      repositoryPath: repo, extensionId: "antigravity",
    })
    created.push(antigravity.id)
    assert.equal(antigravity.chat_vendor.extension_id, "antigravity")

    // The server owns multiple conversation/session view identities even
    // though the Web frontend mounts only one ChatContainer at a time.
    for (const conversation of [codex, antigravity]) {
      const viewId = `remote-mobile:web-e2e:${randomUUID()}`
      const selected = await request("open", {
        conversationId: conversation.id, viewId, secondary: true,
      })
      assert.equal(typeof selected.model_id, "string")
      assert.ok(selected.model_id.startsWith(conversation.chat_vendor.extension_id === "codex-gateway"
        ? "codex/" : "antigravity/"))
      const snapshot = await request("resync", { conversationId: conversation.id, viewId })
      assert.equal(snapshot.conversationId, conversation.id)
      assert.equal(snapshot.viewId, viewId)
      assert.ok(Array.isArray(snapshot.rows))
      const page = await request("page", { conversationId: conversation.id,
        viewId, page: { type: "page", direction: "older", requestId: 1 } })
      assert.ok(page === false || page.type === "batch")
      opened.push({ conversationId: conversation.id, viewId })
    }
    // Switching visible conversations must not stop another server Session.
    assert.equal((await request("resync", opened[0])).viewId, opened[0].viewId)

    const denied = await fetch(api, { method: "POST", headers: {
      "Content-Type": "application/json", Origin: base.origin,
    }, body: JSON.stringify({ request: { method: "models_unregister", extensionId: "antigravity" } }) })
    assert.equal(denied.status, 403)

    const freshRepo = join(repo, "web-e2e-added-repository")
    await mkdir(freshRepo, { recursive: true })
    const added = await request("create", { repositoryPath: freshRepo })
    created.push(added.id)
    assert.equal(added.repositoryPath.toLowerCase(), freshRepo.toLowerCase())

    const latest = await request("bootstrap")
    for (const conversation of [normal, codex, antigravity, added])
      assert.ok(latest.conversations.some(item => item.id === conversation.id))
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.ok(seen.some(event => event.type === "catalog"),
      "SSE must carry real catalog mutations from the backend")

    const renamed = await request("rename_conversation", {
      conversationId: normal.id, title: "Web Host E2E",
    })
    assert.ok(renamed.conversations.some(item => item.id === normal.id && item.title === "Web Host E2E"))
  } finally {
    for (const view of opened) {
      try { await request("release_view", view) } catch {}
    }
    for (const id of created.reverse()) {
      try {
        const removed = await request("delete_conversation", { conversationId: id })
        assert.equal(removed.deletedId, id)
      } catch (cause) { console.error("Cleanup failed for", id, cause) }
    }
    controller.abort()
    await reading.catch(() => undefined)
  }
})
