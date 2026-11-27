import { test, expect } from "bun:test"
import { Window } from "happy-dom"
import { createExtensionNotifications } from "../../renderer/src/extension_notifications.owner.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"

test("extension install/uninstall banner uses Chat Workspace warning, success and persistent error states", () => {
  const win = new Window()
  const original = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const outlet = document.createElement("section")
    document.body.append(outlet)
    const banners = createExtensionNotifications(outlet, async () => {}, {
      isError: is_hh_error,
      normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }),
    })
    const pending = banners.showStatus("Đang gỡ Browser…", "running", "warning", true)
    expect(outlet.querySelector(".extension-notification.warning")?.textContent)
      .toContain("Đang gỡ Browser")
    banners.clear(pending)
    expect(outlet.querySelector(".extension-notification.warning")).toBeNull()
    banners.showStatus("Plugin confirmed uninstall", "completed", "success")
    expect(outlet.querySelector(".extension-notification.success")?.textContent)
      .toContain("Plugin confirmed uninstall")

    const cause = { source: "browser", operation: "uninstall", type: "dependency_error",
      message: "Locked Chromium storage", data: [{ code: "EBUSY" }], causes: [] }
    banners.show(cause)
    banners.show(cause)
    expect(outlet.querySelectorAll(".extension-notification.error")).toHaveLength(1)
    const failed = outlet.querySelector<HTMLElement>(".extension-notification.error")!
    expect(failed.textContent).toContain("Locked Chromium storage")
    expect(failed.querySelector("pre")?.textContent).toContain("EBUSY")
    expect(failed.querySelector("pre")?.hidden).toBe(true)
    failed.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click()
    expect(failed.querySelector("pre")?.hidden).toBe(false)
    banners.dispose()
    expect(outlet.querySelector(".extension-notification-stack")).toBeNull()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: original })
    void win.happyDOM.close()
  }
})
