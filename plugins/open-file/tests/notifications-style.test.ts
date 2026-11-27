import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("Open File banners keep the Host Extensions layout and colors", () => {
  const host = readFileSync(new URL("../../../host/renderer/src/extension_notifications.css", import.meta.url), "utf8")
  const file = readFileSync(new URL("../src/panel/runtime.css", import.meta.url), "utf8")
  const declarations = (css: string, selector: string) => {
    const escaped = selector.replace(/[.*+?^$`{}()|[\]\\]/gu, "\\$&")
    const match = new RegExp(escaped + "\\s*\\{([^}]*)\\}", "u").exec(css)
    expect(match, "Missing CSS rule: " + selector).not.toBeNull()
    return match![1]!.replace(/\s+/gu, "").replace(/;+$/u, "")
  }
  for (const [hostSelector, fileSelector] of [
    [".extension-notification-stack", ".of-notification-stack"],
    [".extension-notification", ".of-notification"],
    [".extension-notification.warning", ".of-notification.warning"],
    [".extension-notification.success", ".of-notification.success"],
    [".extension-notification__icon", ".of-notification__icon"],
    [".extension-notification__body", ".of-notification__body"],
    [".extension-notification__summary", ".of-notification__summary"],
    [".extension-notification__details", ".of-notification__details"],
    ["#hh-host-panel .extension-notification button", ".of-panel .of-notification button"],
  ]) {
    expect(declarations(file, fileSelector!)).toEqual(declarations(host, hostSelector!))
  }
})
