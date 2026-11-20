import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Window } from "happy-dom"

test("Host-owned Chat Workspace error notice retains CSS outside ChatContainer", async () => {
  const browser = new Window()
  try {
    const style = browser.document.createElement("style")
    style.textContent = readFileSync(resolve(import.meta.dir,
      "../../../package/chat-ui-react/src/presentation/error_banner/styles.css"), "utf8")
    browser.document.head.append(style)
    const region = browser.document.createElement("div")
    region.className = "hh-chat-workspace-error-region"
    region.innerHTML = '<div class="error-banner-stack">' +
      '<article class="error-banner error">' +
      '<div class="error-banner__summary">Native renderer mount failed</div>' +
      '</article></div>'
    browser.document.body.append(region)
    expect(browser.getComputedStyle(region).position).toBe("fixed")
    expect(browser.getComputedStyle(region).pointerEvents).toBe("none")
    expect(browser.getComputedStyle(region.querySelector(".error-banner-stack")!).display).toBe("flex")
    const notice = browser.getComputedStyle(region.querySelector(".error-banner")!)
    expect(notice.display).toBe("grid")
    expect(notice.pointerEvents).toBe("auto")
    expect(notice.background).toBe("#d65b63")
  } finally {
    await browser.happyDOM.abort()
  }
})
