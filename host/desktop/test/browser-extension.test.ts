import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Window } from "happy-dom"

test("Host supplies only a panel; Browser extension creates and owns each webview", () => {
  const win = new Window()
  const captured: Array<{ extensionId: string; switchLifecycle: string;
    mount(context: { runtimeId: string }): () => void }> = []
  ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
    register: (spec: typeof captured[number]) => captured.push(spec),
  }
  win.document.body.innerHTML = '<section id="hh-extension-view"></section>'
  const source = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts", import.meta.url), "utf8")
  const javascript = new Bun.Transpiler({ loader: "ts", target: "browser" }).transformSync(source)
  new Function("window", "document", javascript)(win, win.document)
  expect(captured).toHaveLength(1)
  const spec = captured[0]!
  expect(spec.extensionId).toBe("browser")
  expect(spec.switchLifecycle).toBe("dispose")
  const metadata: Array<{ extensionId: string; tabKey?: number; title: string;
    faviconUrl: string | null; url: string; loading: boolean }> = []
  win.addEventListener("hh:extension-tab-metadata", event => {
    metadata.push((event as CustomEvent).detail)
  })
  const dispose = spec.mount({ runtimeId: "hh-extension-view" })
  const query = (key: number, action: string, phrase?: string) => {
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-command", { detail: {
      extensionId: "browser", tabKey: key, action, query: phrase,
    } }))
  }
  try {
    expect(win.document.querySelector(".hh-browser-start-input")).not.toBeNull()
    expect(win.document.querySelectorAll("webview")).toHaveLength(0)
    query(3, "open", "codex")
    const pages = win.document.querySelectorAll(".hh-browser-page")
    expect(pages).toHaveLength(1)
    const guest = pages[0]!.querySelector("webview") as HTMLElement & { src: string }
    expect(guest.getAttribute("partition")).toBe("persist:hh-browser")
    expect(guest.getAttribute("src")).toBe("https://www.google.com/search?q=codex")
    expect(metadata.at(-1)).toEqual({ extensionId: "browser", tabKey: 3,
      title: "www.google.com", faviconUrl: "https://www.google.com/favicon.ico",
      url: "https://www.google.com/search?q=codex", loading: true })
    guest.dispatchEvent(Object.assign(new win.Event("page-title-updated"), { title: "codex - Google Search" }))
    guest.dispatchEvent(Object.assign(new win.Event("page-favicon-updated"), {
      favicons: ["https://www.google.com/favicon.ico"],
    }))
    expect(metadata.at(-1)).toEqual({ extensionId: "browser", tabKey: 3,
      title: "codex - Google Search", faviconUrl: "https://www.google.com/favicon.ico",
      url: "https://www.google.com/search?q=codex", loading: true })
    expect(pages[0]!.querySelectorAll(".hh-browser-nav")).toHaveLength(3)
    expect(pages[0]!.querySelector(".hh-browser-reload")?.getAttribute("aria-label")).toBe("Tải lại")
    const navGroup = pages[0]!.querySelector(".hh-browser-nav-group")!
    expect([...navGroup.children].map(child => child.className)).toEqual([
      "hh-browser-nav", "hh-browser-nav",
      "hh-browser-nav hh-browser-reload",
    ])
    const icons = navGroup.querySelectorAll("button svg")
    expect(icons).toHaveLength(3)
    expect([...icons].map(svg => svg.getAttribute("viewBox"))).toEqual(["0 0 24 24", "0 0 24 24", "0 0 24 24"])
    expect([...icons].map(svg => svg.querySelectorAll("path").length)).toEqual([2, 2, 2])
    query(4, "open", "https://example.com/")
    expect(win.document.querySelectorAll(".hh-browser-page")).toHaveLength(2)
    const bodies = win.document.querySelectorAll(".hh-browser-page")
    expect([...bodies].map(page => page.hasAttribute("hidden"))).toEqual([true, false])
    expect(bodies[1]!.querySelector("webview")?.getAttribute("src"))
      .toBe("https://example.com/")
    expect(metadata.at(-1)).toEqual({ extensionId: "browser", tabKey: 4,
      title: "example.com", faviconUrl: "https://example.com/favicon.ico",
      url: "https://example.com/", loading: true })
    guest.dispatchEvent(Object.assign(new win.Event("did-navigate"), { url: "https://docs.example.org/" }))
    expect(metadata.at(-1)).toEqual({ extensionId: "browser", tabKey: 3,
      title: "docs.example.org", faviconUrl: "https://docs.example.org/favicon.ico",
      url: "https://docs.example.org/", loading: true })
    query(3, "activate")
    expect([...bodies].map(page => page.hasAttribute("hidden"))).toEqual([false, true])
    expect(bodies[0]!.querySelector("webview")?.getAttribute("src"))
      .toBe("https://www.google.com/search?q=codex")
    // Duplicate Host initial-open after a contribution remount must not load
    // the guest a second time (e.g. restarting a YouTube video).
    guest.dispatchEvent(new win.Event("did-finish-load"))
    expect(metadata.at(-1)?.loading).toBe(false)
    expect(pages[0]!.querySelector<HTMLElement>(".hh-browser-loading")?.hidden).toBe(true)
    query(3, "open", "codex")
    expect(pages[0]!.querySelector("webview")).toBe(guest)
    expect(pages[0]!.querySelector<HTMLElement>(".hh-browser-loading")?.hidden).toBe(true)
    expect(win.document.querySelectorAll("webview")).toHaveLength(2)
    query(3, "close")
    expect(win.document.querySelectorAll(".hh-browser-page")).toHaveLength(1)
    query(4, "close")
    expect(win.document.querySelectorAll(".hh-browser-page")).toHaveLength(0)
    expect(win.document.querySelector(".hh-browser-start")?.hasAttribute("hidden")).toBe(false)
  } finally {
    dispose()
    expect(win.document.querySelector(".hh-browser")).toBeNull()
    void win.happyDOM.close()
  }
})

test("browser search shows a per-tab spinner until navigation settles", () => {
  const win = new Window()
  const captured: Array<{ mount(context: { runtimeId: string }): () => void }> = []
  ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
    register: (spec: typeof captured[number]) => captured.push(spec),
  }
  win.document.body.innerHTML = '<section id="hh-extension-view"></section>'
  const source = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts", import.meta.url), "utf8")
  new Function("window", "document", new Bun.Transpiler({ loader: "ts", target: "browser" })
    .transformSync(source))(win, win.document)
  const dispose = captured[0]!.mount({ runtimeId: "hh-extension-view" })
  const command = (tabKey: number, query: string) => win.dispatchEvent(new win.CustomEvent(
    "hh:extension-tab-command", { detail: { extensionId: "browser", tabKey, action: "open", query } }))
  try {
    // Starting a search from the empty Browser screen shows the spinner
    // before the WebView's first asynchronous did-start-loading notification.
    const start = win.document.querySelector<HTMLInputElement>(".hh-browser-start-input")!
    start.value = "robot control"
    start.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    const first = win.document.querySelector<HTMLElement>(".hh-browser-page")!
    const guest = first.querySelector("webview")!
    const loading = first.querySelector<HTMLElement>(".hh-browser-loading")!
    expect(guest.getAttribute("src")).toBe("https://www.google.com/search?q=robot%20control")
    expect(loading.hidden).toBe(false)
    expect(loading.textContent).toBe("")
    expect(loading.querySelector(".hh-browser-loading-label")).toBeNull()
    expect(loading.querySelector(".hh-browser-spinner")?.getAttribute("aria-hidden")).toBe("true")
    guest.dispatchEvent(new win.Event("did-start-loading"))
    expect(loading.hidden).toBe(false)
    guest.dispatchEvent(new win.Event("did-stop-loading"))
    expect(loading.hidden).toBe(false)
    guest.dispatchEvent(new win.Event("did-finish-load"))
    expect(loading.hidden).toBe(true)
    // Google/Chromium can start several late resource loads even after results
    // render. None may bring the already-dismissed overlay back.
    for (let index = 0; index < 3; index++) {
      guest.dispatchEvent(new win.Event("did-start-loading"))
      guest.dispatchEvent(new win.Event("did-stop-loading"))
      expect(loading.hidden).toBe(true)
    }
    // Subframes and same-document navigations also leave the overlay alone.
    guest.dispatchEvent(Object.assign(new win.Event("did-start-navigation"), {
      isMainFrame: false, isInPlace: false, url: "https://www.google.com/frame",
    }))
    expect(loading.hidden).toBe(true)
    guest.dispatchEvent(Object.assign(new win.Event("did-start-navigation"), {
      isMainFrame: true, isInPlace: true, url: "https://www.google.com/search?q=robot%20control#fragment",
    }))
    expect(loading.hidden).toBe(true)

    // Another search from the address bar must react immediately, without
    // waiting for did-start-loading. An aborted old request is not an error.
    const address = first.querySelector<HTMLInputElement>(".hh-browser-address")!
    address.value = "typescript spinner"
    address.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(loading.hidden).toBe(false)
    guest.dispatchEvent(Object.assign(new win.Event("did-fail-load"), {
      errorCode: -3, isMainFrame: true, errorDescription: "ERR_ABORTED",
    }))
    expect(loading.hidden).toBe(false)
    guest.dispatchEvent(new win.Event("did-finish-load"))
    expect(loading.hidden).toBe(true)

    // Real main-frame navigations (links/reloads/back) do show loading, but
    // subframe failures or stop-loading pulses cannot dismiss them early.
    guest.dispatchEvent(Object.assign(new win.Event("did-start-navigation"), {
      isMainFrame: true, isInPlace: false, url: "https://another.example.com/",
    }))
    expect(loading.hidden).toBe(false)
    guest.dispatchEvent(new win.Event("did-stop-loading"))
    expect(loading.hidden).toBe(false)
    guest.dispatchEvent(Object.assign(new win.Event("did-fail-load"), {
      errorCode: -105, isMainFrame: false, errorDescription: "subframe",
    }))
    expect(loading.hidden).toBe(false)
    guest.dispatchEvent(Object.assign(new win.Event("did-fail-load"), {
      errorCode: -105, isMainFrame: true, errorDescription: "ERR_NAME_NOT_RESOLVED",
    }))
    expect(loading.hidden).toBe(true)
    expect(first.querySelector(".hh-browser-notice")?.textContent).toBe("ERR_NAME_NOT_RESOLVED")

    command(8, "another search")
    const second = win.document.querySelectorAll<HTMLElement>(".hh-browser-page")[1]!
    const secondLoading = second.querySelector<HTMLElement>(".hh-browser-loading")!
    expect(secondLoading.hidden).toBe(false)
    expect(loading.hidden).toBe(true)
    second.querySelector("webview")!.dispatchEvent(new win.Event("did-finish-load"))
    expect(secondLoading.hidden).toBe(true)
    second.querySelector("webview")!.dispatchEvent(new win.Event("did-start-loading"))
    expect(secondLoading.hidden).toBe(true)
  } finally {
    dispose()
    void win.happyDOM.close()
  }
})

test("Browser reports tab loading by main-frame lifecycle, never late resource loading", () => {
  const win = new Window()
  const specs: Array<{ mount(context: { runtimeId: string }): () => void }> = []
  ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
    register: (spec: typeof specs[number]) => specs.push(spec),
  }
  win.document.body.innerHTML = '<section id="hh-extension-view"></section>'
  const src = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts", import.meta.url), "utf8")
  new Function("window", "document", new Bun.Transpiler({ loader: "ts", target: "browser" })
    .transformSync(src))(win, win.document)
  const updates: Array<{ tabKey: number; loading: boolean }> = []
  win.addEventListener("hh:extension-tab-metadata", event =>
    updates.push((event as CustomEvent).detail))
  const dispose = specs[0]!.mount({ runtimeId: "hh-extension-view" })
  try {
    const send = (key: number, action: string, query?: string) => win.dispatchEvent(
      new win.CustomEvent("hh:extension-tab-command", { detail: {
        extensionId: "browser", tabKey: key, action, query,
      } }))
    send(12, "open", "https://example.com")
    const guest = win.document.querySelector("webview")!
    expect(updates.at(-1)).toMatchObject({ tabKey: 12, loading: true })
    guest.dispatchEvent(new win.Event("did-finish-load"))
    expect(updates.at(-1)).toMatchObject({ tabKey: 12, loading: false })
    const settledCount = updates.length
    for (let index = 0; index < 4; index++) {
      guest.dispatchEvent(new win.Event("did-start-loading"))
      guest.dispatchEvent(new win.Event("did-stop-loading"))
    }
    expect(updates.every((item, i) => i < settledCount || item.loading === false)).toBe(true)
    guest.dispatchEvent(Object.assign(new win.Event("did-start-navigation"), {
      isMainFrame: false, isInPlace: false, url: "https://example.com/frame",
    }))
    expect(updates.at(-1)?.loading).toBe(false)
    guest.dispatchEvent(Object.assign(new win.Event("did-start-navigation"), {
      isMainFrame: true, isInPlace: false, url: "https://example.com/reload",
    }))
    expect(updates.at(-1)?.loading).toBe(true)
    guest.dispatchEvent(Object.assign(new win.Event("did-fail-load"), {
      errorCode: -3, isMainFrame: true, errorDescription: "ERR_ABORTED",
    }))
    expect(updates.at(-1)?.loading).toBe(true)
    guest.dispatchEvent(Object.assign(new win.Event("did-fail-load"), {
      errorCode: -105, isMainFrame: true, errorDescription: "ERR_NAME_NOT_RESOLVED",
    }))
    expect(updates.at(-1)?.loading).toBe(false)
    send(13, "open", "other query")
    expect(updates.at(-1)).toMatchObject({ tabKey: 13, loading: true })
    send(12, "activate")
    expect(updates.at(-1)).toMatchObject({ tabKey: 13, loading: true })
  } finally {
    dispose()
    void win.happyDOM.close()
  }
})

test("Browser binds the empty address screen to the Host tab and restores URLs after a remount", () => {
  const win = new Window()
  const previousDocument = globalThis.document
  // The isolated Browser script relies only on the Host-provided view registry.
  const specs: Array<{ mount(context: { runtimeId: string }): () => void }> = []
  ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
    register: (spec: typeof specs[number]) => specs.push(spec),
  }
  win.document.body.innerHTML = '<section id="hh-extension-view"></section>'
  const source = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts", import.meta.url), "utf8")
  new Function("window", "document", new Bun.Transpiler({ loader: "ts", target: "browser" })
    .transformSync(source))(win, win.document)
  const metadata: Array<{ tabKey?: number; url?: string }> = []
  win.addEventListener("hh:extension-tab-metadata", event =>
    metadata.push((event as CustomEvent).detail))
  const command = (key: number, action: string, query?: string) => win.dispatchEvent(
    new win.CustomEvent("hh:extension-tab-command", { detail: {
      extensionId: "browser", tabKey: key, action, ...(query ? { query } : {}),
    } }))
  let dispose = specs[0]!.mount({ runtimeId: "hh-extension-view" })
  try {
    command(7, "activate")
    const start = win.document.querySelector<HTMLInputElement>(".hh-browser-start-input")!
    start.value = "https://www.youtube.com/watch?v=abc"
    start.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }))
    const first = win.document.querySelector<HTMLElement>(".hh-browser-page")!
    const originalGuest = first.querySelector("webview")
    expect(metadata.at(-1)).toEqual({
      tabKey: 7, url: "https://www.youtube.com/watch?v=abc",
      extensionId: "browser", title: "www.youtube.com", faviconUrl: "https://www.youtube.com/favicon.ico",
      loading: true,
    })
    command(7, "activate", "https://www.youtube.com/watch?v=abc")
    expect(win.document.querySelector("webview")).toBe(originalGuest)
    expect(win.document.querySelectorAll("webview")).toHaveLength(1)
    // Simulate an unexpected contribution remount while the Host tab survives.
    dispose()
    dispose = specs[0]!.mount({ runtimeId: "hh-extension-view" })
    expect(win.document.querySelectorAll("webview")).toHaveLength(0)
    command(7, "activate", metadata.at(-1)!.url)
    expect(win.document.querySelector("webview")?.getAttribute("src"))
      .toBe("https://www.youtube.com/watch?v=abc")
    expect(win.document.querySelector(".hh-browser-start")?.hasAttribute("hidden")).toBe(true)
    command(7, "close")
    expect(win.document.querySelectorAll("webview")).toHaveLength(0)
    expect(win.document.querySelector(".hh-browser-start")?.hasAttribute("hidden")).toBe(false)
  } finally {
    dispose()
    void win.happyDOM.close()
    Object.defineProperty(globalThis, "document", { configurable: true, value: previousDocument })
  }
})

test("Browser recent searches update only on direct Enter, not history clicks or restored tabs", async () => {
  const win = new Window()
  const previousFetch = globalThis.fetch
  const recent = ["first phrase", "older phrase"]
  const writes: string[] = []
  globalThis.fetch = (async (_url: string | URL | Request, options?: RequestInit) => {
    if (options?.method === "POST") {
      const term = String(options.body).trim()
      writes.push(term)
      recent.splice(0, recent.length, term,
        ...recent.filter(item => item.toLowerCase() !== term.toLowerCase()).slice(0, 9))
    }
    return new Response(JSON.stringify(recent), {
      status: 200, headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch
  const specs: Array<{ mount(context: { runtimeId: string; assetBase: string }): () => void }> = []
  ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
    register: (spec: typeof specs[number]) => specs.push(spec),
  }
  win.document.body.innerHTML = '<section id="hh-extension-view"></section>'
  const source = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts", import.meta.url), "utf8")
  new Function("window", "document", new Bun.Transpiler({ loader: "ts", target: "browser" })
    .transformSync(source))(win, win.document)
  const mount = () => specs[0]!.mount({
    runtimeId: "hh-extension-view", assetBase: "http://127.0.0.1:8899/owned/",
  })
  const flush = async () => new Promise<void>(done => setImmediate(done))
  const command = (action: string, query?: string) => win.dispatchEvent(new win.CustomEvent(
    "hh:extension-tab-command", { detail: {
      extensionId: "browser", tabKey: 3, action, ...(query ? { query } : {}),
    } }))
  let dispose = mount()
  try {
    await flush()
    const listing = () => [...win.document.querySelectorAll(".hh-browser-recent-items button")]
      .map(node => node.textContent)
    expect(listing()).toEqual(["first phrase", "older phrase"])
    win.document.querySelectorAll<HTMLButtonElement>(".hh-browser-recent-items button")[1]!.click()
    expect(win.document.querySelector("webview")?.getAttribute("src"))
      .toBe("https://www.google.com/search?q=older%20phrase")
    expect(writes).toEqual([])
    command("close")
    const start = win.document.querySelector<HTMLInputElement>(".hh-browser-start-input")!
    start.value = "entered directly"
    start.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }))
    await flush()
    expect(writes).toEqual(["entered directly"])
    expect(listing()).toEqual(["entered directly", "first phrase", "older phrase"])
    const address = win.document.querySelector<HTMLInputElement>(".hh-browser-address")!
    address.value = "another direct term"
    address.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }))
    await flush()
    expect(writes).toEqual(["entered directly", "another direct term"])
    address.focus()
    expect(win.document.querySelector<HTMLElement>(".hh-browser-suggestions")!.hidden).toBe(false)
    const history = win.document.querySelectorAll<HTMLButtonElement>(".hh-browser-suggestions button")
    expect([...history].map(item => item.textContent)).toEqual([
      "another direct term", "entered directly", "first phrase", "older phrase",
    ])
    history[2]!.click()
    expect(writes).toHaveLength(2)
    expect((win.document.querySelector("webview") as HTMLElement & { src: string }).src)
      .toBe("https://www.google.com/search?q=first%20phrase")
    address.value = "https://example.com/path"
    address.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }))
    await flush()
    expect(writes).toHaveLength(2)
    command("close")
    dispose()
    dispose = mount()
    await flush()
    expect(listing()).toEqual(["another direct term", "entered directly", "first phrase", "older phrase"])
    command("activate", "https://example.com/path")
    expect(writes).toHaveLength(2)
  } finally {
    dispose()
    globalThis.fetch = previousFetch
    void win.happyDOM.close()
  }
})
