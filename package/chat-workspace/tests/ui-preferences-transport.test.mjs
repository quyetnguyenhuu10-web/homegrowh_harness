import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createChatRendererHttp } from "../../../plugins/chat-workspace/scripts/chat-renderer-http.mjs"

const appearance = {
  ai: { fontFamily: "Arial", color: "#112233" },
  user: { fontFamily: "Verdana", color: "#223344" },
  tool: { fontFamily: "Consolas", color: "#334455" },
  repository: { fontFamily: "monospace", color: "#445566" },
  conversation: { fontFamily: "", color: "#556677" },
}

test("Chat HTTP/SSE distributes the complete saved appearance to independent WebContents listeners", {
  timeout: 15_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-ui-preferences-sse-"))
  let saved = { locale: "vi", showTodoList: true, showThinking: true,
    userBubbleColor: "#212225", webKeywordColor: "", maxRequestRetries: 0 }
  let renderer
  renderer = createChatRendererHttp({
    assets: directory,
    request: async request => {
      if (request.method === "get_ui_preferences") return saved
      if (request.method === "set_ui_preferences") {
        saved = { ...request.preferences }
        renderer.event({ type: "ui_preferences_changed",
          webKeywordColor: saved.webKeywordColor ?? "", preferences: saved })
        return saved
      }
      throw Error("Unexpected request: " + request.method)
    },
    fonts: async () => false, images: async () => false,
  })
  const server = createServer((request, response) => {
    void renderer.handle(request, response).catch(cause => {
      response.writeHead(500); response.end(String(cause))
    })
  })
  const controllers = [new AbortController(), new AbortController()]
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const base = `http://127.0.0.1:${server.address().port}/chat/`
    const streams = await Promise.all(controllers.map(controller =>
      fetch(base + "events", { signal: controller.signal })))
    const readers = streams.map(stream => stream.body.pipeThrough(new TextDecoderStream()).getReader())
    const changed = { locale: "en", showTodoList: false, showThinking: false,
      userBubbleColor: "#AABBCC", webKeywordColor: "#C0FFEE",
      maxRequestRetries: 3, textAppearance: appearance }
    const save = await fetch(base + "api", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "set_ui_preferences", preferences: changed } }),
    }).then(response => response.json())
    assert.deepEqual(save, { value: changed, error: null })
    for (const reader of readers) {
      let packet = ""
      for (let i = 0; i < 8 && !packet.includes("ui_preferences_changed"); i++) {
        const fragment = await reader.read()
        assert.equal(fragment.done, false, "A live WebContents subscriber disconnected")
        packet += fragment.value
      }
      const line = packet.split(/\r?\n/).find(entry => entry.startsWith("data: "))
      assert.ok(line, "No complete UI preference SSE event was delivered")
      const event = JSON.parse(line.slice(6))
      assert.deepEqual(event, {
        type: "ui_preferences_changed", webKeywordColor: "#C0FFEE", preferences: changed,
      }, "Every independently connected renderer must receive the same entire preference snapshot")
    }
    const recovery = await fetch(base + "api", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "get_ui_preferences" } }),
    }).then(response => response.json())
    assert.deepEqual(recovery, { value: changed, error: null },
      "A renderer that missed SSE must recover the same saved preferences by HTTP")
  } finally {
    controllers.forEach(controller => controller.abort())
    renderer.close()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})
