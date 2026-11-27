import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Window } from "happy-dom"
import { createHostSearchHistory } from "../src/host_search_history.owner.js"
import { createExtensionTabs } from "../../renderer/src/extension_tabs.owner.js"
type ExtensionEntry = {id:string;name:string;icon:string;installed?:boolean;iconUrl?:string;[key:string]:unknown}
const updateTabs = (tabs: ReturnType<typeof createExtensionTabs>, entries: ExtensionEntry[]) => tabs.update(entries.filter(e=>e.installed!==false).map(e=>({id:e.id,title:e.name,icon:e.iconUrl??"http://127.0.0.1:4567/icon.svg"})))

test("Host persists ten most recent distinct searches across owners, serializes writes and rejects corrupt records", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-host-recent-"))
  try {
    const history = createHostSearchHistory(profile)
    expect(await history.list()).toEqual([])
    await Promise.all(Array.from({ length: 12 }, (_, i) => history.remember("query " + (i + 1))))
    expect(await history.list()).toEqual(Array.from({ length: 10 }, (_, i) => "query " + (12 - i)))
    await history.remember(" QUERY 5 ")
    const expected = ["QUERY 5", ...Array.from({ length: 10 }, (_, i) => "query " + (12 - i))
      .filter(item => item !== "query 5")].slice(0, 10)
    expect(await history.list()).toEqual(expected)
    const restored = createHostSearchHistory(profile)
    expect(await restored.list()).toEqual(expected)
    expect(JSON.parse(await readFile(join(profile, "host-search-history.json"), "utf8")))
      .toEqual({ version: 1, recent: expected })
    await expect(restored.remember("  ")).rejects.toThrow()
    await writeFile(join(profile, "host-search-history.json"), '{"version":1,"recent":["x","x"]}')
    await expect(restored.list()).rejects.toThrow("Invalid Host search history")
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
})

test("Host Enter writes only Host history; history clicks search again without changing recency", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-host-recent-ui-"))
  const originalDocument = globalThis.document
  const win = new Window()
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const history = createHostSearchHistory(profile)
    const emitted: string[] = []
    const html = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const entries = [{ id: "browser", name: "Browser", description: "",
      icon: "browser", installed: true, searchFallback: true, view: "right.panel" }] as ExtensionEntry[]
    const create = () => {
      const tabs = createExtensionTabs({
        icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
        open: () => {}, home: () => {}, close: () => {}, refresh: () => {},
        searchSubmit: (_id, _key, query) => { emitted.push(query) },
        searchActivate: () => {}, searchClose: () => {},
        searchHistory: history, onHistoryError: cause => { throw cause },
      })
      updateTabs(tabs, entries)
      return tabs
    }
    document.body.innerHTML = html
    let tabs = create()
    const flush = async () => {
      // The renderer serializes writes, then the Host profile owner commits.
      for (let i = 0; i < 10; i++) await new Promise<void>(done => setImmediate(done))
    }
    const committed = async (first: string) => {
      for (let i = 0; i < 120; i++) {
        if ((await history.list())[0] === first) return
        await new Promise<void>(done => setTimeout(done, 10))
      }
      throw Error("Host search history write did not complete")
    }
    const enter = (query: string) => {
      const input = document.querySelector<HTMLInputElement>(".hh-extension-searchbar input")!
      input.value = query
      input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    }
    try {
      await flush()
      for (let i = 1; i <= 11; i++) enter("host query " + i)
      await committed("host query 11")
      expect(await history.list()).toEqual(Array.from({ length: 10 }, (_, i) => "host query " + (11 - i)))
      const input = document.querySelector<HTMLInputElement>(".hh-extension-searchbar input")!
      input.focus()
      const suggestions = () => [...document.querySelectorAll<HTMLButtonElement>(
        ".hh-extension-search-history-item")]
      expect(suggestions()).toHaveLength(10)
      expect(suggestions().map(item => item.textContent))
        .toEqual(Array.from({ length: 10 }, (_, i) => "host query " + (11 - i)))
      const beforeClick = await history.list()
      suggestions()[5]!.click()
      expect(emitted.at(-1)).toBe("host query 6")
      await flush()
      expect(await history.list()).toEqual(beforeClick)
      enter("HOST QUERY 6")
      await committed("HOST QUERY 6")
      expect(await history.list()).toEqual(["HOST QUERY 6",
        ...beforeClick.filter(value => value !== "host query 6")].slice(0, 10))
      tabs.dispose()
      document.body.innerHTML = html
      tabs = create()
      const restoredInput = document.querySelector<HTMLInputElement>(".hh-extension-searchbar input")!
      restoredInput.focus()
      for (let i = 0; i < 120 && suggestions()[0]?.textContent !== "HOST QUERY 6"; i++)
        await new Promise<void>(done => setTimeout(done, 10))
      expect(suggestions()[0]?.textContent).toBe("HOST QUERY 6")
      expect(document.querySelector<HTMLElement>(".hh-extension-search-history")!.hidden).toBe(false)
      updateTabs(tabs, [{ ...entries[0]!, installed: false }])
      expect(suggestions()[0]?.disabled).toBe(true)
      enter("uninstalled browser")
      await flush()
      expect(await history.list()).not.toContain("uninstalled browser")
    } finally { tabs.dispose() }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument })
    await win.happyDOM.close()
    await rm(profile, { recursive: true, force: true })
  }
})
