import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { chromium } from "playwright-core"

const liveUrl = process.env.HH_WEB_E2E_URL
const testRepository = process.env.HH_WEB_E2E_REPO
const executablePath = process.env.CHROME_PATH ?? [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync)

test("original SplitLayout, vendor icons and one LazyChatContainer survive switching providers", {
  skip: !liveUrl || !testRepository || !executablePath
    ? "Requires a running isolated Web Host, explicit E2E repository and Chrome/Edge" : false,
  timeout: 100_000,
}, async () => {
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ["--no-sandbox"] })
  const context = await browser.newContext({ viewport: { width: 1365, height: 870 } })
  const page = await context.newPage()
  const failures = [], owned = [], openedViews = []
  page.on("pageerror", error => failures.push(error.message))
  page.on("request", req => {
    if (!req.url().endsWith("/api") || req.method() !== "POST") return
    try {
      const body = req.postDataJSON()?.request
      if (body?.method === "open" && body.conversationId && body.viewId)
        openedViews.push({ conversationId: body.conversationId, viewId: body.viewId })
    } catch { /* Non-JSON traffic is outside this test. */ }
  })
  const api = new URL("./api", liveUrl)
  async function request(method, fields = {}) {
    const response = await fetch(api, { method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(liveUrl).origin },
      body: JSON.stringify({ request: { method, ...fields } }) })
    const result = await response.json()
    assert.equal(result.error, null, JSON.stringify(result.error))
    return result.value
  }
  try {
    const base = await request("bootstrap")
    const repo = testRepository
    assert.ok(repo)
    const codex = await request("web_vendor_create", {
      extensionId: "codex-gateway", repositoryPath: repo,
    })
    owned.push(codex.id)
    const antigravity = await request("web_vendor_create", {
      extensionId: "antigravity", repositoryPath: repo,
    })
    owned.push(antigravity.id)

    await page.goto(liveUrl, { waitUntil: "domcontentloaded" })
    await page.locator(".hh-workspace-frame .left-panel").waitFor()
    await page.locator(".hh-chat-pane .hh-chat-container").waitFor()
    assert.equal(await page.locator(".hh-chat-pane .hh-chat-container").count(), 1)
    assert.equal(await page.locator(".hh-workspace-frame .left-panel").count(), 1)
    assert.equal(await page.locator(".mobile-topbar, .mobile-conversation-label, .web-kind-choice").count(), 0,
      "No handwritten header, extra title or vendor selector may remain")

    // Regression for the reported splitter failure: the SDK splitter used to
    // move independently while a later fixed-width rule kept BOTH the
    // navigation host and ChatContainer stationary.
    const geometry = () => page.evaluate(() => {
      const bounds = selector => {
        const rect = document.querySelector(selector).getBoundingClientRect()
        return { x: rect.x, width: rect.width, right: rect.right }
      }
      return { nav: bounds(".left-panel-host"), chat: bounds(".hh-chat-pane"),
        container: bounds(".hh-chat-pane .hh-chat-container"),
        composer: bounds(".chat-composer") }
    })
    const beforeDrag = await geometry()
    const separator = await page.locator(".hh-navigation-split").boundingBox()
    assert.ok(separator)
    await page.mouse.move(separator.x + separator.width / 2, separator.y + 135)
    await page.mouse.down()
    await page.mouse.move(separator.x + separator.width / 2 + 100, separator.y + 135, { steps: 12 })
    await page.mouse.up()
    await page.waitForTimeout(450)
    const afterDrag = await geometry()
    assert.ok(afterDrag.nav.width - beforeDrag.nav.width > 70,
      `Navigation did not resize: ${JSON.stringify({ beforeDrag, afterDrag })}`)
    assert.ok(afterDrag.chat.x - beforeDrag.chat.x > 70 &&
      beforeDrag.chat.width - afterDrag.chat.width > 70 &&
      beforeDrag.container.width - afterDrag.container.width > 70,
      `SDK ChatContainer did not resize with navigation: ${JSON.stringify({ beforeDrag, afterDrag })}`)
    assert.ok(Math.abs(afterDrag.chat.right - beforeDrag.chat.right) < 1,
      "ChatContainer right edge must stay attached to the viewport")

    const vendorButton = label => page.locator('.left-panel-host .left-panel__project-conversation')
      .filter({ has: page.locator(`.hh-vendor-navigation-icon[aria-label="${label}"]`) })
    assert.ok(await vendorButton("Codex").count() >= 1)
    assert.ok(await vendorButton("Antigravity").count() >= 1)
    const codexMask = page.locator('.hh-vendor-navigation-icon[aria-label="Codex"] .hh-vendor-codex-mark').first()
    assert.match(await codexMask.evaluate(element => getComputedStyle(element).maskImage), /codex\.svg/)
    await vendorButton("Codex").last().click()
    await page.waitForFunction(id => document.querySelector(".hh-chat-pane .hh-chat-container")?.
      getAttribute("data-conversation-id") === id, codex.id)
    assert.equal(await page.locator(".chat-header__title").innerText(), codex.title)
    assert.equal(await page.locator(".hh-chat-container").count(), 1)
    assert.equal(await page.locator(".web-vendor-surface, .web-vendor-chat").count(), 0,
      "Clicking a vendor conversation in Workspace navigation must NOT open vendor UI")
    await vendorButton("Antigravity").last().click()
    await page.waitForFunction(id => document.querySelector(".hh-chat-pane .hh-chat-container")?.
      getAttribute("data-conversation-id") === id, antigravity.id)
    assert.equal(await page.locator(".chat-header__title").innerText(), antigravity.title)
    assert.equal(await page.locator(".hh-chat-container").count(), 1)
    assert.equal(await page.locator(".web-vendor-surface, .web-vendor-chat").count(), 0)

    // The HOME rail, not a right panel or custom header, owns the two
    // complete built-in extension interfaces. Their original shipped JS/CSS,
    // graph navigation, account management and Astryx pill must actually mount.
    assert.equal(await page.locator(".hh-app-rail__vendor").count(), 0,
      "Do not append a second Home-rail button group")
    assert.equal(await page.locator(".hh-app-rail__mcp, .hh-app-rail__personalization").count(), 2)
    assert.equal(await page.locator("#hh-host-panel, .hh-right-panel").count(), 0)
    for (const item of [
      { extensionId: "codex-gateway", rail: ".hh-app-rail__mcp",
        application: "mcp", prefix: "cw", conversationId: codex.id },
      { extensionId: "antigravity", rail: ".hh-app-rail__personalization",
        application: "personalization", prefix: "ag", conversationId: antigravity.id },
    ]) {
      await page.locator(".hh-chat-pane .hh-chat-container").evaluate(node => {
        node.dataset.sharedViewportBeforeVendor = "retained"
      })
      await page.locator(item.rail).click()
      await page.locator(`.hh-chat-layout[data-application-view="${item.application}"] .hh-application-view`).waitFor()
      const layout = await page.evaluate(() => {
        const frame = document.querySelector(".hh-chat-layout").getBoundingClientRect()
        const rail = document.querySelector(".hh-app-rail").getBoundingClientRect()
        const app = document.querySelector(".hh-application-view").getBoundingClientRect()
        return { frameRight: frame.right, railRight: rail.right, appLeft: app.left,
          appRight: app.right, appHeight: app.height, navHidden: getComputedStyle(
            document.querySelector(".left-panel-host")).visibility === "hidden",
          splitterDisabled: getComputedStyle(document.querySelector(".hh-navigation-split")).pointerEvents === "none" }
      })
      assert.ok(Math.abs(layout.appLeft - layout.railRight) <= 1, JSON.stringify(layout))
      assert.ok(Math.abs(layout.appRight - layout.frameRight) <= 1, JSON.stringify(layout))
      assert.ok(layout.appHeight > 500 && layout.navHidden && layout.splitterDisabled, JSON.stringify(layout))
      const icon = await page.locator(item.rail).evaluate(button => ({
        mask: getComputedStyle(button, "::before").maskImage,
        background: getComputedStyle(button, "::before").backgroundImage,
        color: getComputedStyle(button).color,
      }))
      if (item.extensionId === "codex-gateway") {
        assert.match(icon.mask, /codex\.svg/, JSON.stringify(icon))
        assert.ok(!icon.color.includes("0, 0, 0"), JSON.stringify(icon))
      } else assert.match(icon.background, /antigravity\.svg/, JSON.stringify(icon))
      await page.locator(`.${item.prefix}-vendor-panel .hh-vendor-pill`).waitFor()
      assert.equal(await page.locator(".hh-chat-container").count(), 1)
      assert.equal(await page.locator(".hh-chat-pane .hh-chat-container[data-shared-viewport-before-vendor='retained']").count(), 1,
        "Opening vendor account/navigation must retain the existing single Workspace ChatContainer")
      assert.equal(await page.locator(".hh-application-view .hh-chat-container, .web-vendor-chat").count(), 0,
        "Vendor account/navigation must never mount its own chat container")
      await page.locator(".hh-vendor-pill__brand").click()
      await page.locator('[role="tab"][data-tab-value="accounts"]').click()
      await page.waitForFunction(prefix => {
        const section = document.querySelector(`.${prefix}-account-tab`)
        return section !== null && !section.hasAttribute("hidden")
      }, item.prefix)
      assert.ok(await page.locator(`.${item.prefix}-account-tab .${item.prefix}-guide`).count() > 0)
      await page.locator('[role="tab"][data-tab-value="navigation"]').click()
      await page.locator(".hh-graph__node--chat").first().waitFor()
      await page.locator(`.hh-graph__node--chat[data-conversation-id="${item.conversationId}"]`).click()
      await page.waitForFunction(conversationId =>
        document.querySelector(".hh-chat-layout")?.getAttribute("data-application-view") === "home"
        && document.querySelector(".hh-chat-pane .hh-chat-container")?.
          getAttribute("data-conversation-id") === conversationId,
      item.conversationId)
      assert.equal(await page.locator(".hh-chat-container").count(), 1)
      assert.equal(await page.locator(".web-vendor-surface, .web-vendor-stage, .web-vendor-chat").count(), 0,
        "Web must return to the ONE Workspace ChatContainer, not a vendor-owned chat view")
      assert.equal(await page.locator(".hh-application-view").count(), 0)
    }
    // The original Home icon always returns to the one shared chat pane.
    await page.locator(".hh-app-rail__home").click()
    assert.equal(await page.locator(".web-vendor-surface").count(), 0)
    assert.equal(await page.locator(".hh-chat-pane .hh-chat-container").count(), 1)
    assert.deepEqual(failures, [])
  } finally {
    await page.close()
    for (const view of openedViews) {
      try { await request("release_view", view) } catch {}
    }
    for (const conversationId of owned.reverse()) {
      try {
        let lastError
        for (let attempt = 0; attempt < 10; attempt++) {
          try { await request("delete_conversation", { conversationId }); lastError = null; break }
          catch (error) {
            lastError = error
            await new Promise(resolve => setTimeout(resolve, 150))
          }
        }
        if (lastError) throw lastError
      }
      catch (error) { console.error("Browser test cleanup:", conversationId, error) }
    }
    await context.close()
    await browser.close()
  }
})
