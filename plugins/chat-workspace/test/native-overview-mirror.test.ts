import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { installNativeOverviewMirror } from "../../../package/chat-workspace/src/ui/native_overview_mirror.js"

test("native Demo B chat paints only the Host Overview presentation and forwards original actions", async () => {
  const browser = new Window()
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of ["Element", "DOMParser"]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true,
      value: browser[name as "Element"] })
  }
  Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: browser.DOMParser })
  try {
    let listener: ((value: { visible: boolean; html: string }) => void) | null = null
    const actions: string[] = []
    let stopped = false
    const stop = installNativeOverviewMirror("primary",
      next => { listener = next; next({ visible: false, html: "" }); return () => { stopped = true } },
      async action => { actions.push(action) }, browser.document)
    const present = (label: string) => listener?.({ visible: true, html:
      '<section class="hh-overview-panel" aria-label="Tổng quan">' +
        '<header>Tổng quan</header><div class="hh-overview-items">' +
        '<button class="hh-overview-row" data-hh-overview-action="extension:github">' +
        '<span>' + label + '</span></button></div>' +
        '<button class="hh-overview-row" data-hh-overview-action="catalog">Tiện ích mở rộng</button>' +
        '<img onerror="window.xss=true" src="javascript:alert(1)"/>' +
        '<script>window.xss=true</script></section>' })
    present("Git")
    const mirror = browser.document.getElementById("hh-native-overview-mirror")!
    expect(mirror.hidden).toBe(false)
    expect(mirror.querySelector("header")?.textContent).toBe("Tổng quan")
    expect(mirror.querySelector("script")).toBeNull()
    expect(mirror.querySelector("img")?.getAttribute("onerror")).toBeNull()
    mirror.querySelector<HTMLButtonElement>('[data-hh-overview-action="extension:github"]')!.click()
    mirror.querySelector<HTMLButtonElement>('[data-hh-overview-action="catalog"]')!.click()
    await Promise.resolve()
    expect(actions).toEqual(["extension:github", "catalog"])
    mirror.scrollTop = 31
    present("Git cập nhật")
    expect(mirror.scrollTop).toBe(31)
    expect(mirror.textContent).toContain("Git cập nhật")
    listener?.({ visible:false, html:"" })
    expect(mirror.hidden).toBe(true)
    stop()
    expect(stopped).toBe(true)
    expect(browser.document.getElementById("hh-native-overview-mirror")).toBeNull()
    const sidebar = installNativeOverviewMirror("sidebar",
      () => { throw new Error("Sidebar cannot subscribe to Overview") },
      async () => { throw new Error("Sidebar cannot dispatch Overview") }, browser.document)
    sidebar()
    expect(browser.document.getElementById("hh-native-overview-mirror")).toBeNull()
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await browser.happyDOM.abort()
  }
})
