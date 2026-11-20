import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openChatWorkspaceServer } from "../../../backend/src/server.public.js"

test("embedded Renderer uses only the local Chat Workspace HTTP/SSE channel", async () => {
  const assets = await mkdtemp(join(tmpdir(), "hh-local-renderer-"))
  await writeFile(join(assets, "index.html"), "<h1>Workspace</h1>")
  const seen: string[] = []
  const server = await openChatWorkspaceServer(assets, async request => {
    seen.push(request.method)
    return { owner: "chat-workspace" }
  })
  const root = server.url.slice(0, -"index.html".length)
  const controller = new AbortController()
  try {
    const html = await fetch(server.url)
    expect(html.status).toBe(200)
    expect(await html.text()).toContain("Workspace")

    const result = await fetch(root + "api", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: { method: "bootstrap" } }) })
    expect(await result.json()).toMatchObject({ value: { owner: "chat-workspace" }, error: null })
    expect(seen).toEqual(["bootstrap"])

    const denied = await fetch(root + "api", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: { method: "shutdown" } }) })
    expect(await denied.json()).toMatchObject({
      error: { source: "chat_workspace", operation: "http" },
    })

    const stream = await fetch(root + "events", { signal: controller.signal })
    expect(stream.headers.get("content-type")).toContain("text/event-stream")
    const reader = stream.body?.getReader()
    if (!reader) throw Error("Missing SSE stream")
    server.emit({ type: "status", conversationId: "owner-1", text: "Đang trả lời" })
    const decoder = new TextDecoder()
    let text = ""
    for (let i = 0; i < 4 && !text.includes('"conversationId":"owner-1"'); i++) {
      const next = await reader.read()
      if (next.done) throw Error("SSE stream closed before the event")
      text += decoder.decode(next.value)
    }
    expect(text).toContain('"conversationId":"owner-1"')
    expect(text).toContain("data:")
  } finally {
    controller.abort()
    await server.close()
    await rm(assets, { recursive: true, force: true })
  }
})


test("saved keyword color event fans out to two independently connected chat viewports", async () => {
  const assets = await mkdtemp(join(tmpdir(), "hh-color-events-"))
  await writeFile(join(assets, "index.html"), "<h1>Workspace</h1>")
  const server = await openChatWorkspaceServer(assets, async () => true)
  const root = server.url.slice(0, -"index.html".length)
  const controllers = [new AbortController(), new AbortController()]
  try {
    const streams = await Promise.all(controllers.map(controller =>
      fetch(root + "events", { signal: controller.signal })))
    const readers = streams.map(stream => stream.body!.getReader())
    server.emit({ type: "ui_preferences_changed", webKeywordColor: "#FF0000" })
    for (const reader of readers) {
      let packet = ""
      for (let i = 0; i < 5 && !packet.includes("ui_preferences_changed"); i++) {
        const item = await reader.read()
        if (item.done) throw Error("Chat viewport event stream closed")
        packet += new TextDecoder().decode(item.value)
      }
      expect(packet).toContain('"type":"ui_preferences_changed"')
      expect(packet).toContain('"webKeywordColor":"#FF0000"')
    }
  } finally {
    for (const controller of controllers) controller.abort()
    await server.close()
    await rm(assets, { recursive: true, force: true })
  }
})

