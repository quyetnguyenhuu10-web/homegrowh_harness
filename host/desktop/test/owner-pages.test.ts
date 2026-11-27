import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { createExtensionTabs } from "../../renderer/src/extension_tabs.owner.js"
import type { HostPageCommand } from "../src/desktop_protocol.public.js"

test("generic owner pages share Host tabs, retain DOM on switching, and X releases only its page", () => {
  const win = new Window(), previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-extension-tabs"></div><div id="hh-extension-content"></div>'
    const commands: HostPageCommand[] = [], extensionCloses: string[] = []
    const tabs = createExtensionTabs({ icon: () => document.createElement("span"),
      open() {}, home() {}, refresh() {}, close: id => { extensionCloses.push(id) },
      searchSubmit() {}, searchActivate() {}, searchClose() {} })
    const unregister = tabs.registerPages("sample-owner", command => {
      commands.push(command)
      if (command.action === "activate") {
        const outlet = document.getElementById(command.slotId)!
        if (!outlet.firstChild) outlet.append(document.createElement("input"))
      }
    })
    tabs.openPage("sample-owner", { id: "one", title: "First page" })
    const first = commands.at(-1)!, input = document.getElementById(first.slotId)!.firstChild
    tabs.openPage("sample-owner", { id: "two", title: "Second page" })
    const second = commands.at(-1)!
    expect(first.tabKey).not.toBe(second.tabKey)
    expect(document.getElementById(first.slotId)!.hidden).toBe(true)
    tabs.openPage("sample-owner", { id: "one", title: "Renamed page" })
    expect(commands.at(-1)!.tabKey).toBe(first.tabKey)
    expect(document.getElementById(first.slotId)!.firstChild).toBe(input)
    expect(document.querySelectorAll('.hh-extension-tab')).toHaveLength(3)
    tabs.update([])
    tabs.reopen()
    expect(document.getElementById(first.slotId)!.hidden).toBe(false)
    document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${first.tabKey}"] .hh-extension-tab-close`)!.click()
    expect(commands.filter(command => command.action === "close").map(command => command.pageId)).toEqual(["one"])
    expect(document.getElementById(first.slotId)).toBeNull()
    expect(document.getElementById(second.slotId)).not.toBeNull()
    expect(extensionCloses).toEqual([])
    unregister()
    expect(commands.filter(command => command.action === "close").map(command => command.pageId)).toEqual(["one", "two"])
    expect(() => tabs.openPage("sample-owner", { id: "one", title: "Unregistered" })).toThrow()
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    void win.happyDOM.close()
  }
})
