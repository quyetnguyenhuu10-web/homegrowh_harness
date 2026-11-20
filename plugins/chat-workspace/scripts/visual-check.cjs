/*
 * Isolated Electron renderer screenshot test. Does not start the HH app,
 * import md_ai runtime, or use a user's development Electron profile.
 * Invoked with an Electron executable, not with Node.
 */
const { app, BrowserWindow } = require("electron")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..")
app.setPath("userData", path.join(root, ".visual-check-profile"))
app.commandLine.appendSwitch("disable-gpu")
void (async () => {
  await app.whenReady()
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  try {
    await win.loadFile(path.join(root, "dist", "index.html"))
    await win.webContents.executeJavaScript(
      "document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))"
    )
    // The demo opens its long-scroll stress fixture by default. Visual
    // contract checks below inspect the separate, explicit tool gallery.
    await win.webContents.executeJavaScript(`(async () => {
      const gallery = document.querySelector('button[title="Demo hội thoại · đầy đủ tool"]')
      if (!gallery) throw Error("Tool gallery conversation is missing")
      gallery.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    const result = await win.webContents.executeJavaScript(`(() => {
      const get = selector => document.querySelector(selector)
      return {
        title: document.title,
        repositoryCount: document.querySelectorAll(".left-panel__project-group").length,
        conversationCount: document.querySelectorAll(".left-panel__project-conversation").length,
        userBubble: !!get(".user-bubble"),
        reply: !!get(".message.assistant"),
        composer: !!get(".composer-shell"),
        navigationWidth: get(".left-panel-host")?.getBoundingClientRect().width ?? 0,
        background: get(".md-demo-chat") ? getComputedStyle(get(".hh-chat-container")).backgroundColor : null,
      }
    })()`)
    const screenshot = await win.webContents.capturePage()
    const output = path.join(root, "dist", "visual-check.png")
    fs.writeFileSync(output, screenshot.toPNG())
    await win.webContents.executeJavaScript(`(() => {
      const viewport = document.querySelector(".chat-transcript")
      if (viewport) viewport.scrollTop = 0
    })()`)
    const topShot = await win.webContents.capturePage()
    fs.writeFileSync(path.join(root, "dist", "visual-check-top.png"), topShot.toPNG())
    const iconCheck = await win.webContents.executeJavaScript(`(async () => {
      const read = document.querySelector('[data-row-id="demo-read"]')
      read?.scrollIntoView({ block: "center" })
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const book = read?.querySelector(".tool-read-book")
      const icon = (key) => document.querySelector('[data-tool-icon="' + key + '"]')
      return {
        total: document.querySelectorAll(".tool-indicator[data-tool-icon]").length,
        svg: document.querySelectorAll(".tool-indicator svg").length,
        bookMask: book ? getComputedStyle(book).maskImage : "",
        bookSize: book ? [book.getBoundingClientRect().width, book.getBoundingClientRect().height] : [],
        globe: !!icon("globe"),
        radar: !!icon("radar"),
        pencil: !!icon("pencil"),
        terminal: !!icon("square-terminal"),
        todo: !!icon("list-todo"),
      }
    })()`)
    const iconsShot = await win.webContents.capturePage()
    fs.writeFileSync(path.join(root, "dist", "visual-check-tools.png"), iconsShot.toPNG())
    fs.writeFileSync(path.join(root, "dist", "visual-check-icons.json"), JSON.stringify(iconCheck, null, 2))
    const shellCheck = await win.webContents.executeJavaScript(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const row = document.querySelector('[data-row-id="demo-shell"]')
      const summary = row?.querySelector(".shell-tool__summary")
      const collapsed = summary?.getAttribute("aria-expanded") === "false"
        && summary.textContent.includes("bun test")
        && !summary.textContent.includes("Run UI tests")
        && !row.querySelector(".shell-tool__bubble")
      const heading = row?.querySelector(".shell-tool__heading")
      const name = row?.querySelector(".shell-tool__name")
      const detail = row?.querySelector(".shell-tool__detail")
      const textAlignment = !!heading && !!name && !!detail
        && getComputedStyle(heading).alignItems === "baseline"
        && Math.abs(name.getBoundingClientRect().bottom - detail.getBoundingClientRect().bottom) <= 3
      summary?.click()
      await settle()
      const expanded = summary?.getAttribute("aria-expanded") === "true"
        && summary.textContent.includes("Run UI tests")
        && !summary.textContent.includes("bun test")
      const bubble = row.querySelector(".shell-tool__bubble")
      const command = bubble?.querySelector(".shell-tool__command")
      const output = bubble?.querySelector(".shell-tool__output")
      const colors = [...(output?.querySelectorAll("span[style]") ?? [])].map(node => getComputedStyle(node).color)
      const ansi = colors.length > 2 && new Set(colors).size > 1
        && output.textContent.includes("4 pass")
        && output.textContent.includes("0 fail")
        && !output.textContent.includes("\\x1b")
      const copy = bubble?.querySelectorAll(".shell-tool__copy")?.length === 2
      const palette = bubble && getComputedStyle(bubble).backgroundColor === "rgb(36, 36, 36)"
      const content = command?.textContent === "bun test"
      row.scrollIntoView({ block: "center" })
      await settle()
      const current = { collapsed, expanded, textAlignment, ansi, copy, palette, content, colors }
      return current
    })()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-shell.json"), JSON.stringify(shellCheck, null, 2))
    const shellShot = await win.webContents.capturePage()
    fs.writeFileSync(path.join(root, "dist", "visual-check-shell.png"), shellShot.toPNG())
    await win.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-row-id="demo-shell"] .shell-tool__summary')?.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    const editCheck = await win.webContents.executeJavaScript(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const row = document.querySelector('[data-row-id="demo-edit"]')
      const header = row?.querySelector(".edit-tool__summary")
      const path = row?.querySelector(".edit-tool__path")
      const added = row?.querySelector(".edit-tool__added")
      const removed = row?.querySelector(".edit-tool__removed")
      const collapsed = header?.getAttribute("aria-expanded") === "false"
        && header.textContent.includes("Edit")
        && path?.textContent === "D:/homegrowh_harness/src/example.ts"
        && path?.title === "D:/homegrowh_harness/src/example.ts"
        && added?.textContent === "+1"
        && removed?.textContent === "-1"
        && !row?.querySelector(".file-diff-bubble")
      header?.click()
      await settle()
      const bubble = row?.querySelector(".file-diff-bubble")
      const expanded = header?.getAttribute("aria-expanded") === "true"
        && !!bubble
        && path?.textContent === "example.ts"
        && path?.title === "D:/homegrowh_harness/src/example.ts"
        && bubble.textContent.includes("export const answer = 42")
        && bubble.textContent.includes("export const answer = 43")
      const styles = bubble ? getComputedStyle(bubble) : null
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async value => { window.__lastDiffCopy = value }
      } })
      const copyButton = bubble?.querySelector(".file-diff-bubble__copy")
      copyButton?.click()
      await settle()
      const copyText = window.__lastDiffCopy
      const copyValid = copyText === "+ export const answer = 43" + String.fromCharCode(10) + "- export const answer = 42"
        && header?.getAttribute("aria-expanded") === "true"
      row?.scrollIntoView({ block: "center" })
      await settle()
      return { collapsed, expanded, copyValid, copyText, surface: styles?.backgroundColor,
        lines: row?.querySelectorAll(".file-diff-bubble__line").length,
        stats: [added?.textContent, removed?.textContent],
        pathTruncation: getComputedStyle(path).textOverflow,
        arrow: !!row?.querySelector(".edit-tool__chevron.is-open") }
    })()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-edit.json"), JSON.stringify(editCheck, null, 2))
    fs.writeFileSync(path.join(root, "dist", "visual-check-edit.png"),
      (await win.webContents.capturePage()).toPNG())
    await win.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-row-id="demo-edit"] .edit-tool__summary')?.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    const richDiffCheck = await win.webContents.executeJavaScript(`(async () => {
      const row = document.querySelector('[data-row-id="demo-edit-alias"]')
      row?.querySelector(".edit-tool__summary")?.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const oldRows = row?.querySelectorAll(".file-diff-bubble__line--removed") ?? []
      const newRows = row?.querySelectorAll(".file-diff-bubble__line--added") ?? []
      const context = row?.querySelectorAll(".file-diff-bubble__line--context") ?? []
      const filename = row?.querySelector(".edit-tool__path")
      row?.scrollIntoView({ block: "center" })
      return {
        oldRows: oldRows.length, newRows: newRows.length, contextRows: context.length,
        filename: filename?.textContent,
        absoluteTooltip: filename?.title,
      }
    })()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-rich-diff.json"), JSON.stringify(richDiffCheck, null, 2))
    fs.writeFileSync(path.join(root, "dist", "visual-check-rich-diff.png"),
      (await win.webContents.capturePage()).toPNG())
    await win.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-row-id="demo-edit-alias"] .edit-tool__summary')?.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    const writeCheck = await win.webContents.executeJavaScript(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const row = document.querySelector('[data-row-id="demo-write"]')
      const header = row?.querySelector(".write-tool__summary")
      const path = row?.querySelector(".write-tool__path")
      const count = row?.querySelector(".write-tool__added")
      const collapsed = header?.getAttribute("aria-expanded") === "false"
        && header.textContent.includes("Write")
        && path?.textContent === "D:/homegrowh_harness/src/example.ts"
        && path?.title === "D:/homegrowh_harness/src/example.ts"
        && count?.textContent === "+2"
        && !row?.querySelector(".file-diff-bubble")
      header?.click()
      await settle()
      const bubble = row?.querySelector(".file-diff-bubble")
      const expanded = header?.getAttribute("aria-expanded") === "true"
        && !!bubble
        && path?.textContent === "example.ts"
        && path?.title === "D:/homegrowh_harness/src/example.ts"
        && bubble.textContent.includes("export const answer = 42")
        && bubble.textContent.includes("console.log(answer)")
      bubble?.querySelector(".file-diff-bubble__copy")?.click()
      await settle()
      const copyText = window.__lastDiffCopy
      const copyValid = copyText === "+ export const answer = 42" + String.fromCharCode(10) + "+ console.log(answer)"
        && header?.getAttribute("aria-expanded") === "true"
      const background = bubble ? getComputedStyle(bubble).backgroundColor : null
      row?.scrollIntoView({ block: "center" })
      await settle()
      return { collapsed, expanded, copyValid, copyText, background,
        lines: bubble?.querySelectorAll(".file-diff-bubble__line").length,
        ellipsis: path ? getComputedStyle(path).textOverflow : null,
        arrow: !!row?.querySelector(".write-tool__chevron.is-open") }
    })()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-write.json"), JSON.stringify(writeCheck, null, 2))
    fs.writeFileSync(path.join(root, "dist", "visual-check-write.png"),
      (await win.webContents.capturePage()).toPNG())
    await win.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-row-id="demo-write"] .write-tool__summary')?.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    // Real DOM disclosure check: overview must be useful before expanding;
    // source payload and technical parameters must be available on demand.
    const contentCheck = await win.webContents.executeJavaScript(`(async () => {
      const row = (id) => document.querySelector('[data-row-id="' + id + '"]')
      const text = (id) => row(id)?.textContent || ""
      const read = row("demo-read")
      const before = read?.querySelector(".tool-header")?.getAttribute("aria-expanded")
      const overview = text("demo-read").includes("tool_renderer.tsx")
        && text("demo-read").includes("export function renderTool")
        && !text("demo-read").includes("Lines from 0")
      const glob = text("demo-glob").includes("chat_container/index.tsx")
      const grep = text("demo-grep").includes("src/chat_container/types.ts:40")
      const web = text("demo-web-search").includes("Model Context Protocol")
      const terminal = text("demo-terminal-manager").includes("Terminal commands")
      const task = text("demo-todo").includes("Current: Port individual renderers")
      read.querySelector(".tool-header").click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const after = read.querySelector(".tool-header").getAttribute("aria-expanded")
      const details = !!read.querySelector(".tool-code-panel") && text("demo-read").includes("Lines from 0")
        && text("demo-read").includes("maximum 120")
      return { before, overview, glob, grep, web, terminal, task, after, details }
    })()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-content.json"), JSON.stringify(contentCheck, null, 2))
    const detailedShot = await win.webContents.capturePage()
    fs.writeFileSync(path.join(root, "dist", "visual-check-expanded.png"), detailedShot.toPNG())
    await win.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-row-id="demo-read"] .tool-header')?.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    const geometry = await win.webContents.executeJavaScript(`(() => [...document.querySelectorAll(".transcript-row")]
      .map((row) => {
        const child = row.firstElementChild
        const heading = row.querySelector(".markdown h3:first-child")
        const outer = row.getBoundingClientRect()
        const inner = child?.getBoundingClientRect()
        return { type: row.className, top: outer.top, bottom: outer.bottom,
          contentTop: inner?.top, contentBottom: inner?.bottom,
          paddingBottom: getComputedStyle(row).paddingBottom,
          headingMargin: heading ? getComputedStyle(heading).marginTop : null }
      }))()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-geometry.json"), JSON.stringify(geometry, null, 2))
    const responsive = []
    for (const width of [1024, 780]) {
      win.setSize(width, 800)
      await win.webContents.executeJavaScript(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
      )
      const metrics = await win.webContents.executeJavaScript(`(() => {
        const inspect = selector => {
          const el = document.querySelector(selector)
          return el ? { width: el.clientWidth, scrollWidth: el.scrollWidth,
            overflow: el.scrollWidth - el.clientWidth } : null
        }
        return {
          layout: inspect(".md-demo-main"),
          transcript: inspect(".chat-transcript"),
          composer: inspect(".composer-shell"),
          choices: inspect(".composer-bottom"),
          horizontalBodyOverflow: document.body.scrollWidth - document.body.clientWidth
        }
      })()`)
      responsive.push({ width, ...metrics })
      if (width === 780) {
        const longCommand = await win.webContents.executeJavaScript(`(async () => {
          const row = document.querySelector('[data-row-id="demo-shell-alias"]')
          row?.scrollIntoView({ block: "center" })
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          const detail = row?.querySelector(".shell-tool__detail")
          const style = detail ? getComputedStyle(detail) : null
          return { textOverflow: style?.textOverflow, whiteSpace: style?.whiteSpace,
            clientWidth: detail?.clientWidth, scrollWidth: detail?.scrollWidth,
            chevron: !!row?.querySelector(".shell-tool__chevron"),
            collapsed: row?.querySelector(".shell-tool__summary")?.getAttribute("aria-expanded") === "false" }
        })()`)
        responsive[responsive.length - 1].shellLongCommand = longCommand
        if (longCommand.textOverflow !== "ellipsis" || longCommand.whiteSpace !== "nowrap"
          || !(longCommand.scrollWidth > longCommand.clientWidth) || !longCommand.chevron || !longCommand.collapsed)
          process.exitCode = 1
      }
      const shot = await win.webContents.capturePage()
      fs.writeFileSync(path.join(root, "dist", `visual-check-${width}.png`), shot.toPNG())
      if (metrics.horizontalBodyOverflow > 1 || (metrics.choices?.overflow ?? 0) > 1) {
        process.exitCode = 1
      }
    }
    fs.writeFileSync(path.join(root, "dist", "visual-check-responsive.json"), JSON.stringify(responsive, null, 2))
    // The composer must match the actual md_ai order AND keep the Homegrowh
    // access/model/reasoning selectors functional, with no application bridge.
    win.setSize(1440, 900)
    const modelDropupCheck = await win.webContents.executeJavaScript(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const trigger = document.querySelector(".chat-composer__model")
      trigger.click()
      await settle()
      const popup = document.querySelector(".model-dropup")
      if (!popup) return { found: false, expanded: trigger.getAttribute("aria-expanded"),
        popovers: [...document.querySelectorAll(".composer-popover")].map(el => el.className) }
      const style = getComputedStyle(popup)
      const options = [...popup.querySelectorAll(".model-dropup__option")]
      const current = options.find(option => option.classList.contains("is-selected"))
      const result = {
        width: Math.round(popup.getBoundingClientRect().width),
        background: style.backgroundColor,
        maxHeight: style.maxHeight,
        names: options.map(option => option.querySelector(".model-dropup__option-name")?.textContent),
        selectedName: current?.querySelector(".model-dropup__option-name")?.textContent,
        selectedCheck: current ? getComputedStyle(current.querySelector(".iicon-model-dropup-check")).opacity : null,
        meta: options[0]?.querySelector(".model-dropup__option-meta")?.textContent,
        searchBarAbsent: !popup.querySelector(".model-menu__search"),
        headerAbsent: !popup.querySelector(".model-menu__heading"),
        providerGroupsAbsent: !popup.querySelector(".model-menu__provider"),
        reasoning: !!popup.querySelector(".composer-reasoning-editor"),
      }
      return result
    })()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-model-menu.json"), JSON.stringify(modelDropupCheck, null, 2))
    const modelShot = await win.webContents.capturePage()
    fs.writeFileSync(path.join(root, "dist", "visual-check-model-menu.png"), modelShot.toPNG())
    await win.webContents.executeJavaScript(`(async () => {
      document.querySelector(".chat-composer__model")?.click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    const composerCheck = await win.webContents.executeJavaScript(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const root = document.querySelector(".hh-chat-container")
      const add = root.querySelector(".chat-composer__add")
      const access = root.querySelector(".chat-composer__sandbox")
      const context = root.querySelector(".chat-composer__context-meter")
      const model = root.querySelector(".chat-composer__model")
      const send = root.querySelector(".chat-composer__send")
      const rect = el => el.getBoundingClientRect()
      const order = rect(add).right <= rect(access).left + 1
        && rect(access).right < rect(context).left
        && rect(context).right <= rect(model).left + 5
        && rect(model).right < rect(send).left
      const originally = { access: access.textContent.trim(), model: model.textContent.trim() }
      const initialReasoningVisible = model.textContent.includes("GPT-6 High")
      add.click()
      await settle()
      const integrations = !!root.querySelector(".composer-popover--add")
      const integrationsNotice = root.querySelector(".composer-popover--add")?.textContent.includes("chưa được kết nối")
      add.click()
      access.click()
      await settle()
      const accessOptions = root.querySelectorAll(".composer-popover--access .popover-options button")
      const full = [...accessOptions].find(button => button.textContent.includes("full_access"))
      full?.click()
      await settle()
      const accessChange = access.textContent.includes("Toàn quyền") && access.dataset.mode === "full"
      model.click()
      await settle()
      const reasoning = root.querySelector(".composer-reasoning-editor")
      const effort = [...(reasoning?.querySelectorAll("button") ?? [])].find(button => button.textContent.trim() === "xhigh")
      effort?.click()
      await settle()
      const reasoningChange = effort?.getAttribute("aria-pressed") === "true"
      const reasoningVisible = model.textContent.includes("GPT-6 Xhigh")
      const modelMenu = !!root.querySelector(".model-menu")
      const modelOption = [...root.querySelectorAll(".model-menu__choice")].find(button => button.textContent.includes("DeepSeek R1"))
      modelOption?.click()
      await settle()
      const modelChange = model.textContent.includes("DeepSeek R1")
      const modelReasoningUpdated = model.textContent.includes("DeepSeek R1 Low")
      model.click()
      await settle()
      const plainModel = [...root.querySelectorAll(".model-menu__choice")]
        .find(button => button.textContent.includes("Bonsai 2"))
      plainModel?.click()
      await settle()
      const noReasoningOmitted = model.textContent.trim() === "Bonsai 2"
      return { order, originally, integrations, integrationsNotice, accessChange, modelMenu,
        initialReasoningVisible, reasoningChange, reasoningVisible, modelChange, modelReasoningUpdated, noReasoningOmitted,
        addBounds: rect(add).toJSON(), accessBounds: rect(access).toJSON(),
        modelBounds: rect(model).toJSON(), sendBounds: rect(send).toJSON() }
    })()`)
    fs.writeFileSync(path.join(root, "dist", "visual-check-composer.json"), JSON.stringify(composerCheck, null, 2))
    console.log(JSON.stringify({ ...result, screenshot: output }, null, 2))
    if (result.repositoryCount < 2 || result.conversationCount < 5 ||
        !result.userBubble || !result.reply || !result.composer ||
        result.navigationWidth < 250 || result.background !== "rgb(26, 26, 26)" ||
        iconCheck.total < 20 || iconCheck.svg < 15 ||
        !iconCheck.bookMask.includes("open-book") || iconCheck.bookSize[0] !== 15 ||
        !iconCheck.globe || !iconCheck.radar || !iconCheck.pencil || !iconCheck.terminal || !iconCheck.todo ||
        contentCheck.before !== "false" || contentCheck.after !== "true" ||
        !contentCheck.overview || !contentCheck.glob || !contentCheck.grep || !contentCheck.web ||
        !contentCheck.terminal || !contentCheck.task || !contentCheck.details ||
        !composerCheck.order || !composerCheck.integrations || !composerCheck.integrationsNotice ||
        !composerCheck.accessChange || !composerCheck.modelMenu ||
        !composerCheck.reasoningChange || !composerCheck.modelChange ||
        !shellCheck.collapsed || !shellCheck.expanded || !shellCheck.textAlignment || !shellCheck.ansi ||
        !shellCheck.copy || !shellCheck.palette || !shellCheck.content ||
        !editCheck.collapsed || !editCheck.expanded || !editCheck.copyValid || editCheck.lines !== 2 ||
        editCheck.surface !== "rgb(20, 20, 20)" || editCheck.pathTruncation !== "ellipsis" ||
        !editCheck.arrow ||
        richDiffCheck.oldRows !== 11 || richDiffCheck.newRows !== 11 || richDiffCheck.contextRows !== 0 ||
        richDiffCheck.filename !== "native_launch.h" ||
        richDiffCheck.absoluteTooltip !== "D:/homegrowh_harness/lib/sandbox/src/windows/native_launch.h" ||
        !writeCheck.collapsed || !writeCheck.expanded || !writeCheck.copyValid || writeCheck.lines !== 2 ||
        writeCheck.background !== "rgb(20, 20, 20)" || writeCheck.ellipsis !== "ellipsis" ||
        !writeCheck.arrow ||
        !composerCheck.initialReasoningVisible || !composerCheck.reasoningVisible ||
        !composerCheck.modelReasoningUpdated || !composerCheck.noReasoningOmitted ||
        modelDropupCheck.width !== 340 || modelDropupCheck.background !== "rgb(41, 41, 41)" ||
        !modelDropupCheck.selectedName || modelDropupCheck.selectedCheck !== "1" ||
        !modelDropupCheck.headerAbsent || !modelDropupCheck.searchBarAbsent ||
        !modelDropupCheck.providerGroupsAbsent || !modelDropupCheck.reasoning) {
      process.exitCode = 1
    }
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    win.destroy()
    app.quit()
  }
})().catch(error => { console.error(error); process.exitCode = 1; app.quit() })
