(() => {
  type Guest = HTMLElement & {
    src: string
    canGoBack(): boolean
    canGoForward(): boolean
    goBack(): void
    goForward(): void
    reload(): void
    getTitle(): string
    getURL(): string
    insertCSS?(css: string): Promise<string>
  }
  type Page = {
    key: number
    body: HTMLElement
    toolbar: HTMLDivElement
    guest: Guest
    back: HTMLButtonElement
    forward: HTMLButtonElement
    address: HTMLInputElement
    notice: HTMLDivElement
    loading: HTMLDivElement
    suggestions: HTMLDivElement
    url: string
    title: string
    faviconUrl: string | null
    tabLoading: boolean
  }
  type ViewSpec = {
    extensionId: string
    viewIds: string[]
    switchLifecycle: "dispose" | "retain"
    tabMode?: "independent"
    mount(context: { runtimeId: string; assetBase?: string }): () => void
  }
  type BrowserWindow = Window & {
    CustomEvent: typeof CustomEvent
    hostViewRegistry: { register(spec: ViewSpec): void; activateTabs?(extensionId: string): void }
  }
  type NavigationEvent = Event & { url: string }
  type NavigationStartedEvent = NavigationEvent & { isMainFrame: boolean; isInPlace: boolean }
  type TitleEvent = Event & { title: string }
  type FaviconEvent = Event & { favicons: string[] }
  type LoadFailureEvent = Event & { errorCode: number; isMainFrame?: boolean; errorDescription?: string }
  type TabCommand = {
    extensionId?: string
    tabKey?: number
    action?: string
    query?: string
  }
  function resolveAddress(input: string): string | null {
    const value = input.trim()
    if (!value) return null
    if (/^https?:\/\//i.test(value)) {
      const url = new URL(value)
      if (!url.hostname || url.username || url.password) throw Error("Địa chỉ URL không hợp lệ")
      return url.href
    }
    const host = !/\s/.test(value) &&
      /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[/?#].*)?$/i.test(value)
    if (host) return new URL("https://" + value).href
    if (/^[a-z][a-z0-9+.-]*:/i.test(value))
      throw Error("Chỉ chấp nhận HTTP hoặc HTTPS")
    return "https://www.google.com/search?q=" + encodeURIComponent(value)
  }
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K, name: string,
  ): HTMLElementTagNameMap[K] => {
    const result = document.createElement(tag)
    result.className = name
    return result
  }
  const browserWindow = window as unknown as BrowserWindow
  const directDocument = document.body?.hasAttribute("data-hh-direct")
  // Standalone documents use the Desktop-owned external website guest.
  const supportsGuest = !directDocument
  // Electron webview content has its own document. Host/panel CSS cannot
  // style the native scrollbars inside that document.
  const guestScrollbarCSS = `
    * { scrollbar-width: thin !important;
        scrollbar-color: rgba(255,255,255,.16) transparent !important; }
    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: rgba(255,255,255,.16);
      border-radius: 8px; border: 2px solid transparent; background-clip: padding-box; }
  `
  // Desktop YouTube centers a ~569px minimum primary column even in a
  // narrower one-column viewport. Its negative left overflow is unreachable
  // at scrollLeft=0. Constrain that column, not the document's scrollbars.
  const youtubeNarrowCSS = `
    @media (max-width: 700px) {
      ytd-watch-flexy:not([is-two-columns_]) #primary.ytd-watch-flexy {
        min-width: 0 !important;
        max-width: calc(100% - 32px) !important;
        box-sizing: border-box !important;
      }
      ytd-watch-flexy:not([is-two-columns_]) #primary-inner.ytd-watch-flexy {
        min-width: 0 !important;
        max-width: 100% !important;
      }
    }
  `
  const contribution: ViewSpec = {
    extensionId: "browser",
    viewIds: ["browser.root"],
    switchLifecycle: "dispose",
    tabMode: "independent",
    mount({ runtimeId, assetBase }) {
      const outlet = document.getElementById(runtimeId)
      if (!outlet) throw Error("Browser outlet is missing")
      const root = el("div", "hh-browser")
      root.dataset.viewId = "browser.root"
      // Host's extension outlet can be wider than the visible panel because
      // it uses an independently clipped sliding surface. Size the Browser's
      // own viewport to the *visible intersection*: otherwise the guest
      // computes scrollWidth for pixels that the Host has already clipped.
      const clipped = (overflow: string) => /^(hidden|clip|auto|scroll)$/.test(overflow)
      const ancestors: HTMLElement[] = []
      for (let node = outlet.parentElement; node; node = node.parentElement)
        ancestors.push(node)
      const syncViewport = (): void => {
        const bounds = outlet.getBoundingClientRect()
        if (bounds.width <= 0 || bounds.height <= 0) return
        let left = bounds.left, right = bounds.right
        let top = bounds.top, bottom = bounds.bottom
        for (const ancestor of ancestors) {
          const style = browserWindow.getComputedStyle(ancestor)
          const rect = ancestor.getBoundingClientRect()
          if (clipped(style.overflowX || style.overflow)) {
            left = Math.max(left, rect.left)
            right = Math.min(right, rect.right)
          }
          if (clipped(style.overflowY || style.overflow)) {
            top = Math.max(top, rect.top)
            bottom = Math.min(bottom, rect.bottom)
          }
        }
        if (right <= left || bottom <= top) return // Parked or hidden view.
        root.style.left = `${left - bounds.left}px`
        root.style.top = `${top - bounds.top}px`
        root.style.width = `${right - left}px`
        root.style.height = `${bottom - top}px`
      }
      let viewportFrame = 0
      const scheduleViewport = (): void => {
        if (viewportFrame || disposed) return
        viewportFrame = browserWindow.requestAnimationFrame(() => {
          viewportFrame = 0
          if (!disposed) syncViewport()
        })
      }
      const viewportResize = typeof ResizeObserver === "undefined" ? null
        : new ResizeObserver(scheduleViewport)
      viewportResize?.observe(outlet)
      for (const ancestor of ancestors) viewportResize?.observe(ancestor)
      const viewportMutation = typeof MutationObserver === "undefined" ? null
        : new MutationObserver(scheduleViewport)
      for (const ancestor of ancestors) viewportMutation?.observe(ancestor, {
        attributes: true,
        attributeFilter: ["class", "style", "hidden", "data-shell-open", "data-panel-phase"],
      })
      browserWindow.addEventListener("resize", scheduleViewport)
      browserWindow.addEventListener("transitionend", scheduleViewport)
      syncViewport()
      const start = el("section", "hh-browser-start")
      const startContent = el("div", "hh-browser-start-content")
      const startInput = el("input", "hh-browser-start-input")
      startInput.type = "search"
      startInput.placeholder = "Tìm kiếm hoặc nhập địa chỉ web"
      startInput.setAttribute("aria-label", "Tìm kiếm trên trình duyệt")
      const recentPanel = el("section", "hh-browser-recent")
      recentPanel.hidden = true
      const recentItems = el("div", "hh-browser-recent-items")
      recentPanel.append(recentItems)
      startContent.append(startInput, recentPanel)
      start.append(startContent)
      root.append(start)
      outlet.append(root)
      const pages = new Map<number, Page>()
      let recent: string[] = []
      let disposed = false
      const endpoint = assetBase ? new URL("recent-searches", assetBase).href : null
      const fillHistory = (container: HTMLElement, onSelect: (term: string) => void): void => {
        container.replaceChildren()
        for (const term of recent) {
          const button = el("button", "hh-browser-history-item")
          button.type = "button"
          button.textContent = term
          button.title = term
          button.addEventListener("click", () => onSelect(term))
          container.append(button)
        }
      }
      const renderHistory = (): void => {
        recentPanel.hidden = recent.length === 0
        fillHistory(recentItems, term => {
          startInput.value = term
          createPage(selectedKey ?? 0, term)
        })
        for (const page of pages.values()) {
          fillHistory(page.suggestions, term => {
            page.suggestions.hidden = true
            navigate(page, term)
            page.address.blur()
          })
          page.suggestions.hidden = recent.length === 0 || document.activeElement !== page.address
        }
      }
      const loaded = endpoint ? fetch(endpoint, { cache: "no-store" })
        .then(async response => {
          if (!response.ok) throw Error("Cannot load Browser search history")
          const value: unknown = await response.json()
          if (!Array.isArray(value) || !value.every(term => typeof term === "string")) return
          if (!disposed) { recent = value.slice(0, 10); renderHistory() }
        }).catch(() => undefined) : Promise.resolve()
      // Preserve Enter order even if consecutive submissions occur before
      // the previous HTTP write has reached the independent Browser backend.
      let pendingWrite = loaded
      const recordTypedSearch = (input: string): void => {
        const term = input.trim()
        if (!endpoint || !term || term.length > 256) return
        try {
          if (resolveAddress(term) !== "https://www.google.com/search?q=" + encodeURIComponent(term))
            return // URL navigation is not a search keyword.
        } catch { return }
        pendingWrite = pendingWrite.then(async () => {
          const response = await fetch(endpoint, { method: "POST",
            headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: term })
          if (!response.ok) throw Error("Cannot save Browser search history")
          const value: unknown = await response.json()
          if (!disposed && Array.isArray(value) && value.every(item => typeof item === "string")) {
            recent = value.slice(0, 10)
            renderHistory()
          }
        }).catch(() => undefined)
      }
      startInput.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.isComposing && startInput.value.trim()) {
          createPage(selectedKey ?? 0, startInput.value)
          if(supportsGuest) recordTypedSearch(startInput.value)
        }
      })
      let active: number | null = null
      let selectedKey: number | null = null
      const defaultFavicon = (address: string): string | null => {
        try {
          const url = new URL(address)
          return ["https:", "http:"].includes(url.protocol)
            ? new URL("/favicon.ico", url.origin).href : null
        } catch { return null }
      }
      const tabTitle = (page: Page): string => {
        if (page.title) return page.title
        try { return new URL(page.url).hostname || "Tab mới" }
        catch { return "Tab mới" }
      }
      const publishTab = (page: Page): void => {
        const detail: { extensionId: string; title: string; faviconUrl: string | null;
          url: string; loading: boolean; tabKey?: number } =
          { extensionId: "browser", title: tabTitle(page), faviconUrl: page.faviconUrl,
            url: page.url, loading: page.tabLoading }
        if (page.key !== 0) detail.tabKey = page.key
        window.dispatchEvent(new browserWindow.CustomEvent("hh:extension-tab-metadata", { detail }))
      }
      const show = (key: number | null): void => {
        active = key
        if (key !== null) selectedKey = key
        start.toggleAttribute("hidden", key !== null)
        for (const [id, page] of pages) {
          page.body.toggleAttribute("hidden", id !== key)
          page.body.inert = id !== key
        }
        scheduleViewport()
      }
      const report = (page: Page, message: string): void => {
        page.notice.textContent = message
        page.notice.hidden = !message
      }
      const setLoading = (page: Page, loading: boolean): void => {
        page.loading.hidden = !loading
        if (page.tabLoading !== loading) {
          page.tabLoading = loading
          publishTab(page)
        }
      }
      const update = (page: Page): void => {
        if (document.activeElement !== page.address) page.address.value = page.url
        try {
          page.back.disabled = !page.guest.canGoBack()
          page.forward.disabled = !page.guest.canGoForward()
        } catch {
          page.back.disabled = true
          page.forward.disabled = true
        }
      }
      const navigate = (page: Page, input: string): void => {
        try {
          const url = resolveAddress(input)
          if (!url) return
          page.url = url
          page.title = ""
          page.faviconUrl = defaultFavicon(url)
          report(page, "")
          update(page)
          publishTab(page)
          setLoading(page, true)
          page.guest.src = url
        } catch (cause) {
          setLoading(page, false)
          report(page, cause instanceof Error ? cause.message : String(cause))
        }
      }
      const createPage = (key: number, query: string): void => {
        if (!supportsGuest) {
          try {
            const url = resolveAddress(query)
            if(url && assetBase) {
              startInput.setCustomValidity("")
              const intent=new URL("navigate/intent",assetBase)
              intent.searchParams.set("query",query.trim())
              window.location.assign(intent.href)
            }
          }
          catch (cause) { startInput.setCustomValidity(cause instanceof Error ? cause.message : String(cause)); startInput.reportValidity() }
          return
        }
        const existing = pages.get(key)
        // The Host may replay the initial open after the new Browser view has
        // already restored this tab. Never navigate an existing guest from that
        // replay: doing so reloads a playing video and loses in-page state.
        if (existing) { show(key); return }
        const body = el("section", "hh-browser-page")
        body.hidden = true
        const toolbar = el("div", "hh-browser-toolbar")
        const navGroup = el("div", "hh-browser-nav-group")
        toolbar.append(navGroup)
        const guest = document.createElement("webview") as Guest
        guest.className = "hh-browser-guest"
        guest.setAttribute("partition", "persist:hh-browser")
        guest.addEventListener("dom-ready", () => {
          if (typeof guest.insertCSS !== "function") return
          const hostname = new URL(guest.getURL()).hostname
          const youtube = hostname === "youtube.com" || hostname.endsWith(".youtube.com")
          void guest.insertCSS(guestScrollbarCSS + (youtube ? youtubeNarrowCSS : ""))
            .catch(() => undefined)
        })
        // Set src before attachment so Electron creates the correct isolated guest
        // on its first lifecycle. Never attach a preload or Node bridge.
        let initialUrl = ""
        try { initialUrl = resolveAddress(query) || "" } catch { /* Report after page creation. */ }
        if (initialUrl) guest.setAttribute("src", initialUrl)
        const iconPaths: Record<"back" | "forward" | "reload", string[]> = {
          back: ["m12 19-7-7 7-7", "M19 12H5"],
          forward: ["m12 5 7 7-7 7", "M5 12h14"],
          reload: ["M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8",
            "M21 3v5h-5"],
        }
        const nav = (title: string, icon: keyof typeof iconPaths, action: () => void): HTMLButtonElement => {
          const b = el("button", "hh-browser-nav")
          b.type = "button"; b.title = title; b.setAttribute("aria-label", title)
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
          for (const [name, value] of Object.entries({
            viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
            "stroke-width": icon === "reload" ? "2" : "1.75",
            "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
          })) svg.setAttribute(name, value)
          for (const data of iconPaths[icon]) {
            const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
            path.setAttribute("d", data)
            svg.append(path)
          }
          b.append(svg)
          b.addEventListener("click", action)
          navGroup.append(b)
          return b
        }
        const back = nav("Quay lại", "back", () => {
          if (guest.canGoBack()) guest.goBack()
        })
        const forward = nav("Tiến tới", "forward", () => {
          if (guest.canGoForward()) guest.goForward()
        })
        const reload = nav("Tải lại", "reload", () => guest.reload())
        reload.classList.add("hh-browser-reload")
        const addressWrap = el("div", "hh-browser-address-wrap")
        const address = el("input", "hh-browser-address")
        const suggestions = el("div", "hh-browser-suggestions")
        suggestions.hidden = true
        address.type = "text"; address.spellcheck = false
        address.placeholder = "Nhập địa chỉ hoặc từ khóa"
        address.setAttribute("aria-label", "Địa chỉ trình duyệt")
        address.addEventListener("focus", () => {
          address.select()
          suggestions.hidden = recent.length === 0
        })
        addressWrap.addEventListener("focusout", event => {
          if (!addressWrap.contains(event.relatedTarget as Node | null))
            suggestions.hidden = true
        })
        address.addEventListener("keydown", event => {
          if (event.key === "Enter" && !event.isComposing) {
            const submitted = address.value
            navigate(page, submitted)
            recordTypedSearch(submitted)
            address.blur()
            suggestions.hidden = true
          }
        })
        addressWrap.append(address, suggestions)
        toolbar.append(addressWrap)
        const notice = el("div", "hh-browser-notice")
        notice.hidden = true
        const loading = el("div", "hh-browser-loading")
        loading.setAttribute("role", "status")
        loading.setAttribute("aria-label", "Đang tải trang")
        const spinner = el("span", "hh-browser-spinner")
        spinner.setAttribute("aria-hidden", "true")
        loading.append(spinner)
        loading.hidden = true
        body.append(toolbar, notice, guest, loading)
        root.append(body)
        const page: Page = { key, body, toolbar, guest, back, forward, address, notice, loading, suggestions,
          url: initialUrl, title: "", faviconUrl: defaultFavicon(initialUrl), tabLoading: false }
        pages.set(key, page)
        fillHistory(suggestions, term => {
          suggestions.hidden = true
          navigate(page, term)
          address.blur()
        })
        // WebView can start/stop loading repeatedly for subresources after the
        // results are already visible. Only a new main-frame navigation owns
        // the full-page loading overlay.
        guest.addEventListener("did-start-navigation", event => {
          const navigation = event as NavigationStartedEvent
          if (navigation.isMainFrame && !navigation.isInPlace) setLoading(page, true)
        })
        guest.addEventListener("did-navigate", event => {
          const url = (event as NavigationEvent).url
          if (/^https?:\/\//.test(url) && page.url !== url) {
            page.url = url
            page.title = ""
            page.faviconUrl = defaultFavicon(url)
          }
          update(page)
          publishTab(page)
        })
        guest.addEventListener("did-navigate-in-page", event => {
          const url = (event as NavigationEvent).url
          if (/^https?:\/\//.test(url)) page.url = url
          update(page)
          publishTab(page)
        })
        guest.addEventListener("page-title-updated", event => {
          const title = (event as TitleEvent).title
          page.title = typeof title === "string" ? title.trim() : ""
          publishTab(page)
        })
        guest.addEventListener("page-favicon-updated", event => {
          const favicons = (event as FaviconEvent).favicons
          page.faviconUrl = Array.isArray(favicons)
            ? favicons.find(url => /^https?:\/\//i.test(url)) || defaultFavicon(page.url)
            : defaultFavicon(page.url)
          publishTab(page)
        })
        guest.addEventListener("did-finish-load", () => setLoading(page, false))
        guest.addEventListener("did-stop-loading", () => {
          if (!page.title && typeof guest.getTitle === "function") {
            try { page.title = guest.getTitle() || "" } catch { /* Guest may be destroyed. */ }
          }
          update(page)
          publishTab(page)
        })
        guest.addEventListener("did-fail-load", event => {
          const failure = event as LoadFailureEvent
          if (failure.errorCode !== -3 && failure.isMainFrame !== false) {
            setLoading(page, false)
            report(page, failure.errorDescription || "Không thể tải trang")
          }
        })
        if (initialUrl) { update(page); publishTab(page); setLoading(page, true) }
        else navigate(page, query)
        show(key)
      }
      const command = (event: Event): void => {
        const detail = (event as CustomEvent<TabCommand>).detail
        if (!detail || detail.extensionId !== "browser" || typeof detail.tabKey !== "number" ||
          !Number.isSafeInteger(detail.tabKey)) return
        if (detail.action === "open" && typeof detail.query === "string")
          createPage(detail.tabKey, detail.query)
        if (detail.action === "activate") {
          if (pages.has(detail.tabKey)) show(detail.tabKey)
          else if (typeof detail.query === "string" && detail.query.trim())
            createPage(detail.tabKey, detail.query)
          else {
            show(null)
            selectedKey = detail.tabKey
          }
        }
        if (detail.action === "close") {
          const page = pages.get(detail.tabKey)
          if (page) { page.body.remove(); pages.delete(detail.tabKey) }
          if (active === detail.tabKey) show(null)
        }
      }
      window.addEventListener("hh:extension-tab-command", command)
      const direct = document.body?.hasAttribute("data-hh-direct")
      let events: EventSource | undefined
      if (direct) {
        const initial = new URL(location.href).searchParams.get("query")
        if (initial) createPage(0, initial)
        if (supportsGuest) events = new EventSource(new URL("navigate-events",location.href))
        if (events) events.onmessage = event => {
          const query: unknown = JSON.parse(event.data)
          if (typeof query !== "string") return
          const page = pages.get(0)
          if (page) navigate(page,query)
          else createPage(0,query)
        }
      } else browserWindow.hostViewRegistry.activateTabs?.("browser")
      return () => {
        events?.close()
        disposed = true
        if (viewportFrame) browserWindow.cancelAnimationFrame(viewportFrame)
        viewportResize?.disconnect()
        viewportMutation?.disconnect()
        browserWindow.removeEventListener("resize", scheduleViewport)
        browserWindow.removeEventListener("transitionend", scheduleViewport)
        window.removeEventListener("hh:extension-tab-command", command)
        root.remove()
      }
    },
  }
  if (document.body?.hasAttribute("data-hh-direct")) {
    const dispose = contribution.mount({runtimeId:"hh-extension-view",assetBase:new URL("./",location.href).href})
    window.addEventListener("pagehide",dispose,{once:true})
  } else browserWindow.hostViewRegistry?.register(contribution)
})()
