import { test, after } from "node:test"
import assert from "node:assert/strict"
import { chromium, devices } from "playwright-core"
import { existsSync } from "node:fs"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

const project = fileURLToPath(new URL("..", import.meta.url))
const chrome = process.env.CHROME_PATH ?? [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync)
const port = 15000 + (process.pid % 12000)
const url = `http://127.0.0.1:${port}/`
let server, browser

async function start() {
  server = spawn(process.execPath,
    [join(project, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1",
      "--port", String(port), "--strictPort"],
    { cwd: project, stdio: "pipe", windowsHide: true })
  server.stderr?.on("data", chunk => process.stderr.write(chunk))
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) break }
    catch { /* Vite is starting. */ }
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ["--no-sandbox"] })
}

after(async () => {
  await browser?.close()
  server?.kill()
})

const conversations = [
  { id: "remote-a", title: "Hội thoại thực A", repositoryPath: "D:\\project-a" },
  { id: "remote-b", title: "Hội thoại thực B", repositoryPath: "D:\\project-b" },
  { id: "remote-codex", title: "Codex đang dùng", repositoryPath: "D:\\project-a",
    chat_vendor: { extension_id: "codex-gateway" } },
]
const models = [{ model_id: "test-model", name: "Test Model", provider: "Harness",
  context_limit: 4096, reasoning_efforts: [] }]
const bootstrap = {
  conversations, models, selectedId: "remote-a", activeModelId: "test-model",
  accessOptions: [{ id: "local", filesystem_access: "read_write", network_access: "none" }],
  activeSends: [], pendingWorkspaceAccess: [],
}

test("mobile assets and RPC use separate token-relative directories", async () => {
  const { remoteApiBase } = await import("../src/WebPcApp.remote_transport.support_public.ts")
  const token = "012345678901234567890123456789012345678901234567"
  const page = new URL(`http://192.168.1.9:3700/${token}/mobile/index.html`)
  assert.equal(remoteApiBase(page).href, `http://192.168.1.9:3700/${token}/`)
  assert.equal(remoteApiBase(new URL(`http://192.168.1.9:3700/${token}/mobile/`)).href,
    `http://192.168.1.9:3700/${token}/`)
  assert.equal(remoteApiBase(new URL("http://localhost:5173/")).href, "http://localhost:5173/")
  assert.throws(() => remoteApiBase(page, "http://127.0.0.1:3333/"), /cùng địa chỉ/)
})

test("mobile SDK navigates real backend conversations and sends through Chat Workspace", {
  skip: !chrome && "Chrome or Edge is required for real browser verification",
  timeout: 60_000,
}, async () => {
  await start()
  const context = await browser.newContext({ ...devices["iPhone 13"], browserName: undefined })
  const page = await context.newPage()
  const requests = [], errors = []
  page.on("pageerror", cause => errors.push(cause.message))
  await page.addInitScript(() => {
    Object.defineProperty(window.crypto, "randomUUID", { configurable: true, value: undefined })
    window.__remoteSources = []
    window.EventSource = class {
      constructor() {
        this.readyState = 1
        window.__remoteSources.push(this)
        queueMicrotask(() => this.onopen?.({}))
      }
      close() { this.readyState = 2 }
      emit(data) { this.onmessage?.({ data: JSON.stringify(data) }) }
    }
  })
  await page.route("**/api", async route => {
    const input = JSON.parse(route.request().postData()).request
    requests.push(input)
    let value
    switch (input.method) {
      case "bootstrap": value = bootstrap; break
      case "open": value = { model_id: "test-model" }; break
      case "get_access": value = "local"; break
      case "get_filesystem_mode": value = "workspace_rw_deny"; break
      case "get_host_loopback": value = false; break
      case "get_read_only_folders": value = []; break
      case "resync": value = {
        conversationId: input.conversationId, viewId: input.viewId,
        atTail: true, activities: [], status: "", conversations,
        usage: { used: 2, limit: 4096 },
        rows: [{ type: "user", id: `row-${input.conversationId}`,
          content: `Tin nhắn thực ${input.conversationId}` }],
      }; break
      case "create": value = { id: "remote-created", repositoryPath: input.repositoryPath,
        title: "Cuộc trò chuyện mới" }; break
      case "send": value = { accepted: true, sendId: input.input.id }; break
      case "mcp_list": value = { servers: [] }; break
      default: value = true
    }
    await route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ value, error: null }) })
  })
  try {
    page.setDefaultTimeout(20000)
    await page.goto(url, { waitUntil: "domcontentloaded" })
    await page.locator(".hh-chat-pane .hh-chat-container .chat-composer__input").waitFor()
    assert.equal(await page.evaluate(() => typeof crypto.randomUUID), "function")
    assert.equal(await page.locator(".mobile-pill-column").count(), 0)
    assert.equal(await page.locator(".mobile-topbar, .web-kind-choice").count(), 0,
      "Web Host must not introduce its own Header/vendor selector")
    assert.equal(await page.locator(".hh-workspace-frame .left-panel").count(), 1,
      "Navigation belongs to original ConversationSplitLayout")
    assert.equal(await page.locator(".hh-chat-pane .hh-chat-container").count(), 1)
    const codexMark = page.locator('.left-panel-host .hh-vendor-navigation-icon[aria-label="Codex"] .hh-vendor-codex-mark')
    await codexMark.waitFor()
    assert.ok((await codexMark.evaluate(node => getComputedStyle(node).maskImage)).includes("codex.svg"),
      "Codex SVG is rendered as a theme-colored mask, not a black <img>")
    assert.equal(await page.locator('.left-panel-host .hh-vendor-navigation-icon[aria-label="Codex"] img').count(), 0)
    await page.waitForFunction(() => document.body.textContent.includes("Tin nhắn thực remote-a"))
    assert.ok(requests.some(item => item.method === "open" && item.conversationId === "remote-a"
      && item.secondary === true && item.viewId.startsWith("remote-mobile:")))
    assert.ok(requests.some(item => item.method === "resync" && item.conversationId === "remote-a"))
    await page.locator('.left-panel-host .left-panel__project-conversation[title="Hội thoại thực B"]').click()
    await page.waitForFunction(() => document.body.textContent.includes("Tin nhắn thực remote-b"))
    assert.ok(requests.some(item => item.method === "release_view" && item.conversationId === "remote-a"))
    assert.ok(requests.some(item => item.method === "open" && item.conversationId === "remote-b"
      && item.secondary === true))

    await page.locator('.hh-titlebar-navigation-toggle').click()
    await page.locator(".chat-composer__input").fill("Gửi từ điện thoại")
    await page.locator(".chat-composer__send").click()
    await page.waitForFunction(() => document.body.textContent.includes("Gửi từ điện thoại"))
    await page.waitForFunction(() => window.__remoteSources.some(source => source.readyState === 1))
    const send = requests.find(item => item.method === "send")
    assert.equal(send.input.conversationId, "remote-b")
    assert.equal(send.input.text, "Gửi từ điện thoại")
    assert.ok(send.input.id)
    assert.ok(requests.filter(item => item.method === "open").every(item => item.secondary === true),
      "every Send reopen must remain secondary so mobile cannot take over desktop")
    const latestOpen = requests.filter(item => item.method === "open"
      && item.conversationId === "remote-b").at(-1)
    await page.evaluate(({ id, viewId }) => {
      window.__remoteSources.filter(source => source.readyState === 1).at(-1)?.emit({
        type: "render", conversationId: "remote-b", viewId,
        change: { type: "append", items: [
          { type: "reply", id, content: "Luồng phản hồi trực tiếp" },
        ] },
      })
    }, { id: "remote-streamed-reply", viewId: latestOpen.viewId })
    await page.waitForFunction(() => document.body.textContent.includes("Luồng phản hồi trực tiếp"))
    await page.locator('.hh-titlebar-navigation-toggle').click()
    await page.locator(".left-panel-host .left-panel__project-add-button").click()
    await page.locator("#remote-repo-path").fill("D:\\new-repo-from-phone")
    await page.getByRole("button", { name: "Tạo hội thoại", exact: true }).click()
    await page.waitForFunction(() => document.body.textContent.includes("Cuộc trò chuyện mới"))
    assert.ok(requests.some(item => item.method === "create"
      && item.repositoryPath === "D:\\new-repo-from-phone"))
    assert.ok(requests.some(item => item.method === "open"
      && item.conversationId === "remote-created" && item.secondary === true))
    assert.equal(errors.length, 0, errors.join("\n"))
  } finally {
    await context.close()
  }
})
