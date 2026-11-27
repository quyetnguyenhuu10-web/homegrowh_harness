import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createHostLanguageOwner } from "../../renderer/src/language_owner.js"
import { createPluginLanguage } from "../../../package/desktop_protocol/src/plugin_language.public.js"

const uiPlugins = ["github", "codex_gateway", "agent-demo-spark"]

test("every embedded plugin owns matching Vietnamese and English JSON", () => {
  for (const id of uiPlugins) {
    const read = (language: string) => JSON.parse(readFileSync(
      new URL(`../../../plugins/${id}/src/i18n/${language}.json`, import.meta.url),
      "utf8")) as Record<string, string>
    const vi = read("vi"), en = read("en")
    expect(Object.keys(vi).length).toBeGreaterThan(0)
    expect(Object.keys(vi).sort()).toEqual(Object.keys(en).sort())
    for (const label of Object.keys(vi)) {
      expect(typeof vi[label]).toBe("string")
      expect(typeof en[label]).toBe("string")
    }
  }
})

test("Host owns only language code and sends it through plugin's language API", () => {
  const host = createHostLanguageOwner()
  const panel = createPluginLanguage({
    vi: { title: "Bảng điều khiển", result: "Kết quả" },
    en: { title: "Dashboard", result: "Result" },
  })
  const events: string[] = []
  const unsubscribe = host.subscribe(code => {
    events.push(code)
    panel.language.setLocale(code)
  })
  expect(panel.translate("title")).toBe("Bảng điều khiển")
  host.set("en")
  expect(panel.translate("title")).toBe("Dashboard")
  expect(panel.translate("result")).toBe("Result")
  host.set("en")
  expect(events).toEqual(["vi", "en"])
  host.set("vi")
  expect(panel.translate("result")).toBe("Kết quả")
  unsubscribe()
  host.set("en")
  expect(panel.translate("title")).toBe("Bảng điều khiển")
  expect(() => host.set("fr" as "en")).toThrow()
})

test("Chat Workspace plugin owns call/result labels in both language dictionaries", () => {
  const vi = JSON.parse(readFileSync(new URL(
    "../../../package/chat-ui-react/src/i18n/vi.json", import.meta.url), "utf8")) as Record<string, string>
  const en = JSON.parse(readFileSync(new URL(
    "../../../package/chat-ui-react/src/i18n/en.json", import.meta.url), "utf8")) as Record<string, string>
  for (const label of ["tool.read", "tool.write", "tool.edit", "tool.shell.running",
    "tool.terminal.manager", "tool.mcp.result", "tool.result", "tool.status.failed",
    "tool.computer.observe", "tool.workspace.request", "tool.cancel.done"]) {
    expect(vi[label]?.length).toBeGreaterThan(0)
    expect(en[label]?.length).toBeGreaterThan(0)
  }
})
