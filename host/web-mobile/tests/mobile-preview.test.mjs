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
const port = 16600 + (process.pid % 6400)
const url = `http://127.0.0.1:${port}/`
let server, browser

async function start() {
  server = spawn(process.execPath,
    [join(project, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1",
      "--port", String(port), "--strictPort"],
    { cwd: project, stdio: "pipe", windowsHide: true })
  server.stderr?.on("data", chunk => process.stderr.write(chunk))
  const deadline = Date.now() + 20000
  let ready = false
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) { ready = true; break } }
    catch { /* Vite is starting. */ }
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  assert.ok(ready, "Mobile Vite dev server did not start")
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ["--no-sandbox"] })
}
async function swipe(page, fromX, toX, y) {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x: fromX, y }],
    })
    for (let step = 1; step <= 8; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: fromX + (toX - fromX) * step / 8, y }],
      })
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  } finally {
    await cdp.detach()
  }
}
async function swipeVertical(page, x, fromY, toY) {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x, y: fromY }],
    })
    for (let step = 1; step <= 10; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove", touchPoints: [{
          x, y: fromY + (toY - fromY) * step / 10,
        }],
      })
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  } finally { await cdp.detach() }
}
after(async () => { await browser?.close(); server?.kill() })

const rootRepo = "D:\\mobile-demo"
const provider = id => id === "codex-gateway" ? "codex-model"
  : id === "antigravity" ? "antigravity-model" : "harness-model"
const original = [
  { id: "mobile-normal", title: "Harness demo", repositoryPath: rootRepo },
  { id: "mobile-codex", title: "Codex demo", repositoryPath: rootRepo,
    chat_vendor: { extension_id: "codex-gateway" } },
  { id: "mobile-antigravity", title: "Antigravity demo", repositoryPath: rootRepo,
    chat_vendor: { extension_id: "antigravity" } },
]
const models = [
  { model_id: "harness-model", name: "Harness", provider: "Harness",
    context_limit: 16000, reasoning_efforts: [] },
  { model_id: "codex-model", name: "Codex", provider: "Codex",
    extension_id: "codex-gateway", context_limit: 16000, reasoning_efforts: [] },
  { model_id: "antigravity-model", name: "Antigravity", provider: "Antigravity",
    extension_id: "antigravity", context_limit: 16000, reasoning_efforts: [] },
]
const historyRows = Array.from({ length: 155 }, (_, index) => ({
  type: "user", id: `history-row-${index}`,
  content: `Lịch sử thực tế - hàng ${index}: ${"Nội dung hội thoại ".repeat(7)}`,
}))
const olderRows = Array.from({ length: 80 }, (_, index) => ({
  type: "user", id: `older-row-${index}`,
  content: `Trang lịch sử cũ ${index}: ${"Nội dung trước đó ".repeat(6)}`,
}))

test("mobile bearer URL resolves its own backend API base without a PC bridge", async () => {
  const { remoteApiBase } = await import("../src/MobileApp.remote_transport.support_public.ts")
  const token = "012345678901234567890123456789012345678901234567"
  assert.equal(remoteApiBase(new URL(`http://192.168.1.9:3700/${token}/mobile/index.html`)).href,
    `http://192.168.1.9:3700/${token}/`)
  assert.equal(remoteApiBase(new URL("http://localhost:5174/")).href, "http://localhost:5174/")
  assert.throws(() => remoteApiBase(
    new URL(`http://192.168.1.9:3700/${token}/mobile/index.html`),
    "http://127.0.0.1:3333/"), /cùng địa chỉ/)
})

test("original SDK navigation, one chat, all vendor conversations and new-chat popup", {
  skip: !chrome && "Chrome or Edge is needed for browser testing",
  timeout: 90_000,
}, async () => {
  await start()
  const context = await browser.newContext({ ...devices["iPhone 13"], browserName: undefined })
  const page = await context.newPage()
  const requests = [], errors = []
  let currentConversations = [...original], increment = 0
  page.on("pageerror", cause => errors.push(cause.message))
  await page.addInitScript(() => {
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
    const match = currentConversations.find(item => item.id === input.conversationId)
    let value
    switch (input.method) {
      case "bootstrap": value = {
        conversations: currentConversations, models, selectedId: original[0].id,
        activeModelId: "harness-model", accessOptions: [
          { id: "local", filesystem_access: "read_write", network_access: "none" }],
        activeSends: [], pendingWorkspaceAccess: [],
      }; break
      case "open": value = { model_id: provider(match?.chat_vendor?.extension_id) }; break
      case "get_access": value = "local"; break
      case "get_filesystem_mode": value = "workspace_rw_deny"; break
      case "get_host_loopback": value = false; break
      case "get_read_only_folders": value = []; break
      case "resync": value = { conversationId: input.conversationId, viewId: input.viewId,
        atTail: true, activities: [], status: "", conversations: currentConversations,
        usage: { used: 2, limit: 16000 },
        rows: input.conversationId === "mobile-normal" ? historyRows : [{
          type: "user", id: `row-${input.conversationId}`,
          content: `Tin nhắn ${input.conversationId}` }],
      }; break
      case "page": value = {
        type: "batch", direction: input.page.direction,
        response: { requestId: input.page.requestId,
          hasMore: false, hasOlder: false, hasNewer: true },
        mutations: [{ type: "clear" },
          { type: "append", items: [...olderRows, ...historyRows] }],
      }; break
      case "create": {
        const item = { id: `plain-${++increment}`, title: "Chat Harness mới",
          repositoryPath: input.repositoryPath }
        currentConversations = [item, ...currentConversations]
        value = item; break
      }
      case "web_vendor_create": {
        const item = { id: `vendor-${++increment}`, title: "Chat vendor mới",
          repositoryPath: input.repositoryPath,
          chat_vendor: { extension_id: input.extensionId } }
        currentConversations = [item, ...currentConversations]
        value = item; break
      }
      case "send": value = { accepted: true, sendId: input.input.id }; break
      case "terminal_finish_early": value = { accepted: true }; break
      case "mcp_list": value = { servers: [] }; break
      case "rename_conversation": {
        currentConversations = currentConversations.map(item =>
          item.id === input.conversationId ? { ...item, title: input.title } : item)
        value = { conversations: currentConversations }; break
      }
      case "delete_conversation": {
        currentConversations = currentConversations.filter(item => item.id !== input.conversationId)
        value = { conversations: currentConversations }; break
      }
      default: value = true
    }
    await route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ value, error: null }) })
  })
  try {
    page.setDefaultTimeout(10000)
    await page.goto(url, { waitUntil: "domcontentloaded" })
    await page.locator(".mobile-chat-main .hh-chat-container").waitFor()
    assert.equal(await page.locator(".hh-chat-container").count(), 1)
    assert.equal(await page.locator(".hh-app-rail, .hh-navigation-split, .hh-application-view").count(), 0)
    assert.equal(await page.locator(".mobile-toolbar, .mobile-drawer-toolbar, .chat-header").count(), 0,
      "Do not invent any header above the original ChatContainer or drawer")
    assert.equal(await page.locator(".left-panel").count(), 0, "Drawer must start closed")
    await page.getByRole("button", { name: "Mở điều hướng hội thoại" }).click()
    assert.equal(await page.locator(".mobile-drawer .left-panel").count(), 1)
    const backdrop = await page.locator(".mobile-drawer-backdrop").boundingBox()
    assert.ok(backdrop)
    await page.mouse.click(backdrop.x + backdrop.width - 6, backdrop.y + 120)
    assert.equal(await page.locator(".mobile-drawer").count(), 0,
      "Tapping outside the navigation must return to full-width chat")
    const overlayButton = page.locator(".mobile-navigation-toggle")
    const overlayBox = await overlayButton.boundingBox()
    assert.ok(overlayBox && overlayBox.height <= 38 && overlayBox.y < 60,
      "Navigation toggle must overlay chat without reserving header height")
    assert.ok(requests.some(item => item.method === "open"
      && item.viewId.startsWith("remote-mobile:") && item.secondary === true))

    // Use the real SDK ChatContainer and mobile touch input on a 155-row
    // transcript. The client adapter must acknowledge authoritative history
    // before the SDK can release opening follow-bottom intent.
    const transcript = page.locator(".chat-transcript:not(.chat-transcript--staged)")
    await page.waitForFunction(() =>
      document.querySelectorAll(".chat-transcript:not(.chat-transcript--staged) .transcript-row").length > 140)
    await page.waitForFunction(() => {
      const node = document.querySelector(".chat-transcript:not(.chat-transcript--staged)")
      return node && node.scrollTop > 500 && node.scrollHeight > node.clientHeight + 500
    })
    const initialScroll = await transcript.evaluate(node => node.scrollTop)
    await swipeVertical(page, 220, 200, 610)
    await page.waitForTimeout(400)
    const scrolledUp = await transcript.evaluate(node => node.scrollTop)
    assert.ok(scrolledUp < initialScroll - 70,
      `Touch reader cannot scroll up: ${JSON.stringify({ initialScroll, scrolledUp })}`)
    const activeView = requests.filter(item => item.method === "open"
      && item.conversationId === "mobile-normal").at(-1)?.viewId
    assert.ok(activeView)
    await page.evaluate(({ viewId }) => {
      window.__remoteSources.at(-1)?.emit({
        type: "render", conversationId: "mobile-normal", viewId,
        change: { type: "append", items: [{
          type: "user", id: "new-live-user-message",
          content: "Dữ liệu mới đến trong lúc đọc lịch sử",
        }] },
      })
    }, { viewId: activeView })
    await page.waitForTimeout(500)
    const afterLive = await transcript.evaluate(node => ({
      scrollTop: node.scrollTop, maximum: node.scrollHeight - node.clientHeight,
    }))
    assert.ok(afterLive.maximum - afterLive.scrollTop > 200
      && Math.abs(afterLive.scrollTop - scrolledUp) < 130,
    `Incoming rows must not snap a historical reader to the tail: ${JSON.stringify({
      initialScroll, scrolledUp, afterLive,
    })}`)
    await transcript.evaluate(node => { node.scrollTop = 0 })
    await swipeVertical(page, 200, 230, 495)
    for (let check = 0; check < 40
      && !requests.some(item => item.method === "page" && item.page.direction === "older"); check++)
      await page.waitForTimeout(100)
    assert.ok(requests.some(item => item.method === "page" && item.page.direction === "older"),
      "Original ChatContainer must request an older page on touch at top boundary")
    await page.waitForFunction(() => document.querySelector(
      '.chat-transcript:not(.chat-transcript--staged) .transcript-row[data-row-id="older-row-0"]'),
    undefined, { timeout: 8000 })
    assert.equal(await page.locator(".hh-chat-container").count(), 1,
      "History paging must not allocate a second ChatContainer")

    await page.getByRole("button", { name: "Mở điều hướng hội thoại" }).click()
    assert.equal(await page.locator(".mobile-drawer .left-panel").count(), 1)
    assert.equal(await page.locator(".hh-chat-container").count(), 1)
    await swipe(page, 210, 75, 230)
    assert.equal(await page.locator(".mobile-drawer").count(), 0,
      "Swiping the drawer left must close it without a header or X control")
    await swipe(page, 9, 110, 170)
    assert.equal(await page.locator(".mobile-drawer").count(), 1,
      "Swiping right from the screen edge must open navigation")
    const codexIcon = page.locator(
      '.mobile-drawer .hh-vendor-navigation-icon[aria-label="Codex"] .hh-vendor-codex-mark').first()
    const codexURL = await codexIcon.evaluate(element => {
      const mask = getComputedStyle(element).maskImage
      return mask.match(/url\(["']?([^"')]+)/)?.[1] ?? ""
    })
    assert.match(codexURL, /\/vendor-icons\/codex\.svg$/,
      "Codex must use the HTML asset root, not /assets/vendor-icons")
    assert.equal((await page.request.get(codexURL)).status(), 200)
    await page.locator('.mobile-drawer .left-panel__project-conversation[title="Codex demo"]').click()
    await page.waitForFunction(() => document.querySelector(".hh-chat-container")?.
      getAttribute("data-conversation-id") === "mobile-codex")
    assert.equal(await page.locator(".mobile-drawer").count(), 0)
    assert.equal(await page.locator(".hh-chat-container").count(), 1)
    await page.getByRole("button", { name: "Mở điều hướng hội thoại" }).click()
    await page.locator('.mobile-drawer .left-panel__project-conversation[title="Antigravity demo"]').click()
    await page.waitForFunction(() => document.querySelector(".hh-chat-container")?.
      getAttribute("data-conversation-id") === "mobile-antigravity")
    assert.equal(await page.locator(".hh-chat-container").count(), 1)

    for (const vendor of [
      { id: "codex-gateway", name: "Codex" },
      { id: "antigravity", name: "Antigravity" },
      { id: "harness", name: "Harness" },
    ]) {
      await page.getByRole("button", { name: "Mở điều hướng hội thoại" }).click()
      await page.locator(".mobile-drawer .left-panel__conversation-menu-button").click()
      await page.locator(".mobile-drawer .left-panel__conversation-new-button").click()
      assert.equal(await page.locator(".mobile-new-chat-dialog").count(), 1)
      assert.equal(await page.locator(".mobile-vendor-choice").count(), 3)
      assert.equal(await page.locator('.mobile-new-chat-dialog input[aria-label="Đường dẫn repository"]').count(), 0,
        "An existing repository is selected once, not duplicated as a text input")
      await page.locator(`.mobile-vendor-choice:has(input[value="${vendor.id}"])`).click()
      await page.locator('.mobile-new-chat-dialog button[type="submit"]').click()
      await page.waitForFunction(() => !document.querySelector(".mobile-new-chat-dialog"))
      const create = requests.filter(item => item.method === (vendor.id === "harness"
        ? "create" : "web_vendor_create")).at(-1)
      assert.equal(create.repositoryPath, rootRepo)
      if (vendor.id !== "harness") assert.equal(create.extensionId, vendor.id)
      const opened = requests.filter(item => item.method === "open").at(-1)
      assert.equal(opened.conversationId,
        currentConversations[0].id, `${vendor.name} must open in the shared chat`)
      assert.equal(await page.locator(".hh-chat-container").count(), 1)
      assert.equal(await page.locator(".mobile-drawer, .hh-app-rail").count(), 0)
    }

    await page.getByRole("button", { name: "Mở điều hướng hội thoại" }).click()
    await page.locator(".mobile-drawer .left-panel__project-add-button").click()
    await page.locator("#remote-repo-path").fill("D:\\additional-repository")
    await page.getByRole("button", { name: "Tiếp tục" }).click()
    assert.equal(await page.locator(".mobile-new-chat-dialog").count(), 1)
    await page.locator('.mobile-new-chat-dialog button[type="submit"]').click()
    await page.waitForFunction(() => !document.querySelector(".mobile-new-chat-dialog"))
    assert.ok(requests.some(item => item.method === "create"
      && item.repositoryPath === "D:\\additional-repository"))

    // The original TerminalRun pty=false row already has its own feedback
    // dialog. Mobile must supply the native Host request port and preserve
    // exact Send/ToolCall/Terminal identity, not fabricate a second UI.
    const finalConversation = currentConversations[0].id
    const latestView = requests.filter(item => item.method === "open").at(-1)?.viewId
    assert.ok(latestView)
    await page.evaluate(({ conversationId, viewId }) => {
      const stream = window.__remoteSources.at(-1)
      stream.emit({ type: "activity", activity: {
        conversationId, sendId: "send-pipe-mobile", status: "running",
        startedAtMs: Date.now(), prompt: "Chạy lệnh dài pty false",
      } })
      stream.emit({ type: "render", conversationId, viewId,
        change: { type: "append", items: [{
          id: "terminal-pipe-row", type: "tool", name: "TerminalRun",
          callId: "tool-call-pipe-mobile", sendId: "send-pipe-mobile",
          activeSessionId: "send-pipe-mobile",
          lifecycle: { status: "running", startedAtMs: Date.now() },
          payload: {
            action: "run", arguments: { command: "echo long running", pty: false,
              terminalId: "terminal-pipe-mobile" },
            result: null, success: true, status: "running",
            earlyFinishPendingResult: true,
          },
        }] } })
    }, { conversationId: finalConversation, viewId: latestView })
    const feedback = page.locator('.terminal-run-tool .terminal-finish-early__trigger')
    await feedback.waitFor()
    await feedback.click()
    await page.locator(".terminal-finish-early__message").fill(
      "Dừng lệnh và gửi phản hồi này cho model")
    await page.locator(".terminal-finish-early__submit").click()
    await page.waitForFunction(() =>
      document.querySelector(".terminal-finish-early__saved"))
    const sentFeedback = requests.filter(item => item.method === "terminal_finish_early").at(-1)
    assert.deepEqual({
      conversationId: sentFeedback?.conversationId,
      sendId: sentFeedback?.sendId,
      toolCallId: sentFeedback?.toolCallId,
      terminalId: sentFeedback?.terminalId,
      message: sentFeedback?.message,
    }, {
      conversationId: finalConversation,
      sendId: "send-pipe-mobile",
      toolCallId: "tool-call-pipe-mobile",
      terminalId: "terminal-pipe-mobile",
      message: "Dừng lệnh và gửi phản hồi này cho model",
    })
    assert.equal(errors.length, 0, errors.join("\n"))
  } finally {
    await context.close()
  }
})
