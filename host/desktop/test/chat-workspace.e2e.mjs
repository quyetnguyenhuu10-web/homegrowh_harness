import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve, join } from "node:path"
import { createServer } from "node:net"

const desktop = resolve(import.meta.dirname, "..")
const temporary = mkdtempSync(join(tmpdir(), "hh-chat-workspace-e2e-"))
const workspace = join(temporary, "ordinary-directory")
mkdirSync(workspace)
writeFileSync(join(temporary, "mcp.toml"), "[mcpServers]\n")
const gitMode = process.argv.includes("--git")
const accessMode = process.argv.includes("--access")
if (gitMode) {
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd:workspace, windowsHide:true, encoding:"utf8" })
    if (result.status !== 0) throw Error(result.stderr || "Git fixture setup failed")
  }
  git("init", "-b", "main")
  writeFileSync(join(workspace, "sample.ts"), "export const answer = 1;\n")
  git("add", "sample.ts")
  git("-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-m", "initial")
  writeFileSync(join(workspace, "sample.ts"), "export const answer = 42;\n")
}
const probe = createServer()
await new Promise((done, fail) => {
  probe.once("error", fail)
  probe.listen(0, "127.0.0.1", done)
})
const debugPort = probe.address().port
await new Promise(done => probe.close(done))
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const app = spawn(resolve(desktop, "node_modules/electron/dist/electron.exe"), [
  desktop, `--remote-debugging-port=${debugPort}`, "--hidden",
  "--workspace", workspace, "--db-root", join(temporary, "database"),
  "--profile", join(temporary, "profile"), "--mcp-config", join(temporary, "mcp.toml"),
], { cwd: desktop, windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"] })
let diagnostics = ""
app.stderr.on("data", chunk => {
  diagnostics = (diagnostics + String(chunk)).slice(-10000)
})
const sleep = ms => new Promise(done => setTimeout(done, ms))
const list = async () => await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
async function until(read, check, label, tries = 150) {
  let value
  for (let i = 0; i < tries; i++) {
    try {
      value = await read()
      if (check(value)) return value
    } catch { /* Waiting for native/backend/renderer readiness. */ }
    await sleep(180)
  }
  throw Error(`${label} timed out: ${JSON.stringify(value)}. ${diagnostics}`)
}
async function browser(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })
  let id = 0
  return {
    socket,
    send(method, params) {
      return new Promise((done, fail) => {
        const requestId = ++id
        const timeout = setTimeout(() => { socket.removeEventListener("message", onMessage); fail(Error("CDP timeout")) }, 12000)
        const onMessage = event => {
          const response = JSON.parse(event.data)
          if (response.id !== requestId) return
          clearTimeout(timeout)
          socket.removeEventListener("message", onMessage)
          if (response.error || response.result?.exceptionDetails)
            fail(Error(JSON.stringify(response).slice(0, 1000)))
          else done(response.result)
        }
        socket.addEventListener("message", onMessage)
        socket.send(JSON.stringify({ id: requestId, method, params }))
      })
    },
    async evaluate(expression) {
      const result = await this.send("Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true })
      return result?.result?.value
    },
  }
}
let chat
try {
  const pages = await until(list, availablePages => availablePages.some(candidate => candidate.url.includes("/index.html") &&
    candidate.url.startsWith("http://127.0.0.1:")), "Chat Workspace renderer")
  const page = pages.find(candidate => candidate.url.includes("/index.html") && candidate.url.startsWith("http://127.0.0.1:"))
  chat = await browser(page)
  const state = await until(() => chat.evaluate(`JSON.stringify({
    header: !!document.querySelector(".chat-header"),
    native: typeof window.desktopNative?.extensionConversation,
    chat: typeof window.desktop?.request,
    historyIpc: typeof window.desktopNative?.request,
    protocol: location.protocol
  })`).then(JSON.parse), value => value.header && value.native === "function", "Chat Workspace mount")
  if (state.protocol !== "http:" || state.chat !== "function" || state.historyIpc !== "undefined")
    throw Error(`Chat data still flows through native bridge: ${JSON.stringify(state)}`)
  console.log("CHAT_WORKSPACE_DIRECT_TRANSPORT_PASS", state)
  const embedding = await chat.evaluate(`(() => {
    window.__workspaceChat=document.querySelector('.hh-chat-container');
    return {center:!!document.querySelector('#hh-host-workspace #hh-chat-plugin-root'),
      topbar:!!document.querySelector('#hh-host-workspace-topbar .hh-titlebar-navigation-toggle'),
      splitter:!!document.querySelector('#hh-host-workspace .hh-navigation-split'),
      oldHostNavigation:!!document.getElementById('hh-host-navigation'),
      ownIcon:!!document.querySelector('[data-extension-id="chat-workspace"]')};
  })()`)
  if(!embedding.center||!embedding.topbar||!embedding.splitter||embedding.oldHostNavigation||embedding.ownIcon)
    throw Error("Default embedded workspace ownership failed: "+JSON.stringify(embedding))
  console.log("DEFAULT_WORKSPACE_EMBEDDED_CENTER_TOPBAR_PASS", embedding)

  const boot = await chat.evaluate(`window.desktop.request({method:"bootstrap"})`)
  if (!boot || boot.error || !Array.isArray(boot.value?.conversations))
    throw Error(`Direct Chat bootstrap failed: ${JSON.stringify(boot)}`)
  console.log("DIRECT_BOOTSTRAP_PASS", boot.value.conversations.length)
  const repositoryLabelColors = await until(() => chat.evaluate('JSON.stringify((() => {' +
    'const group=document.querySelector(".left-panel__project-group");' +
    'const title=group?.querySelector(".left-panel__project-name");' +
    'if(!group||!title)return null;' +
    'const active=getComputedStyle(title).color;' +
    'group.classList.remove("is-active");const inactive=getComputedStyle(title).color;' +
    'group.classList.add("is-active");return {active,inactive}' +
    '})())').then(JSON.parse), Boolean, "Repository label palette")
  if (repositoryLabelColors.active !== "rgb(105, 105, 105)" ||
    repositoryLabelColors.inactive !== repositoryLabelColors.active)
    throw Error("Repository label changes color with active conversation: " +
      JSON.stringify(repositoryLabelColors))
  console.log("HOST_REPOSITORY_LABEL_STATIC_COLOR_PASS", repositoryLabelColors)
  const historyButtons = () => chat.evaluate('JSON.stringify([...document.querySelectorAll(".hh-titlebar-history__button")].map(b=>({disabled:b.disabled,label:b.getAttribute("aria-label")})))').then(JSON.parse)
  await until(() => chat.evaluate('document.querySelector(".chat-composer__sandbox-label")?.textContent'),
    Boolean, "Initial navigation location")
  const initialNavigation = await historyButtons()
  if (initialNavigation.length !== 2 || initialNavigation[0].label !== "Quay lại" ||
    initialNavigation[1].label !== "Tiến tới" || initialNavigation.some(b => !b.disabled))
    throw Error("Host titlebar buttons were not initialized: " + JSON.stringify(initialNavigation))
  const panelIconColors = () => chat.evaluate('JSON.stringify((() => {' +
    'const title=document.querySelector(".hh-titlebar-navigation-toggle svg");' +
    'const header=[...document.querySelectorAll(".chat-header__layout-icon")].map(icon=>({' +
      'fill:getComputedStyle(icon,"::before").backgroundColor,' +
      'outline:getComputedStyle(icon.querySelector("svg")).stroke}));' +
    'return {header,title:{fill:getComputedStyle(title.querySelector("path[fill=currentColor]")).fill,' +
      'outline:getComputedStyle(title).stroke}}' +
    '})())').then(JSON.parse)
  const assertPanelIconColors = (colors, phase, leftOpen) => {
    const muted = icon => {
      const match = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(icon.outline)
      return match !== null && match.slice(1).every(channel => Number(channel) <= 190)
    }
    if (colors.header.length !== 2 || colors.header.some(icon =>
      icon.fill !== icon.outline || !muted(icon)) || !muted(colors.title) ||
      (leftOpen ? colors.title.fill !== colors.title.outline :
        colors.title.fill !== "none"))
      throw Error("Left segment must be hollow when closed, outline-grey when open on " + phase +
        ": " + JSON.stringify(colors))
  }
  assertPanelIconColors(await panelIconColors(), "startup", true)

  const navigationLayout = () => chat.evaluate('JSON.stringify((() => {' +
    'const shell=document.querySelector(".hh-chat-layout");' +
    'const navigation=document.querySelector(".left-panel-host");' +
    'const button=document.querySelector(".hh-titlebar-navigation-toggle");' +
    'return {open:shell?.dataset.navigationOpen,visible:getComputedStyle(navigation).visibility,' +
    'panelWidth:navigation.getBoundingClientRect().width,' +
    'split:getComputedStyle(document.querySelector(".hh-navigation-split")).visibility,' +
    'chatWidth:document.querySelector(".hh-chat-pane").getBoundingClientRect().width,' +
    'conversationId:document.querySelector(".hh-chat-container")?.dataset.conversationId,' +
    'pressed:button?.getAttribute("aria-pressed"),label:button?.getAttribute("aria-label"),' +
    'leftFilled:!!button?.querySelector("svg path[fill=currentColor]"),' +
    'panelLeft:button?.querySelector("svg rect")?.getAttribute("y")==="3" &&' +
      'button?.querySelector("svg rect")?.getAttribute("height")==="18" &&' +
      'button?.querySelector("svg rect")?.getAttribute("rx")==="2" &&' +
      'button?.querySelector("svg path[d=\\"M9 3v18\\"]")!==null &&' +
      'button?.querySelector("svg path[fill=currentColor]")?.getAttribute("d")==="M5 3h4v18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z",' +
    'stored:localStorage.getItem("hh.ui.navigation.open")}' +
    '})())').then(JSON.parse)
  const expanded = await navigationLayout()
  if (expanded.open !== "true" || expanded.visible === "hidden" ||
    expanded.pressed !== "true" || !expanded.leftFilled || !expanded.panelLeft)
    throw Error("Header navigation toggle/icon was not initialized: " + JSON.stringify(expanded))
  await chat.evaluate('document.querySelector(".hh-titlebar-navigation-toggle").click();true')
  const collapsed = await until(navigationLayout,
    value => value.open === "false" && value.visible === "hidden" && value.split === "hidden" &&
      value.panelWidth < 1 &&
      value.stored === "false", "Hide conversation navigation")
  if (collapsed.chatWidth <= expanded.chatWidth || collapsed.conversationId !== expanded.conversationId ||
    collapsed.pressed !== "false" || collapsed.label !== "Hiện thanh điều hướng hội thoại")
    throw Error("Hiding navigation lost conversation or did not expand chat: " + JSON.stringify(collapsed))
  assertPanelIconColors(await panelIconColors(), "closed", false)
  await chat.evaluate('document.querySelector(".hh-titlebar-navigation-toggle").click();true')
  const restoredNavigation = await until(navigationLayout,
    value => value.open === "true" && value.visible !== "hidden" &&
      Math.abs(value.panelWidth - expanded.panelWidth) < 1 && value.stored === "true",
    "Restore conversation navigation")
  if (restoredNavigation.conversationId !== expanded.conversationId ||
    Math.abs(restoredNavigation.chatWidth - expanded.chatWidth) > 1 ||
    restoredNavigation.label !== "Ẩn thanh điều hướng hội thoại")
    throw Error("Showing navigation failed to restore previous layout: " + JSON.stringify(restoredNavigation))
  assertPanelIconColors(await panelIconColors(), "reopened", true)
  if(!await chat.evaluate('window.__workspaceChat===document.querySelector(".hh-chat-container")'))
    throw Error("Navigation toggle remounted the chat container")
  await chat.evaluate('document.querySelector(".hh-navigation-split").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));true')
  if(!await chat.evaluate('window.__workspaceChat===document.querySelector(".hh-chat-container")'))
    throw Error("Workspace splitter remounted the chat container")
  console.log("WORKSPACE_TITLEBAR_NAVIGATION_TOGGLE_AND_SPLITTER_PASS")
  await chat.evaluate('document.querySelector(".hh-chat-layout > .hh-app-rail button.hh-app-rail__mcp").click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-layout")?.dataset.applicationView'),
    value => value === "mcp", "Navigate into MCP").catch(async cause => {
      const inspection = await chat.evaluate('JSON.stringify({button:document.querySelector(".hh-app-rail__mcp")?.outerHTML,rail:document.querySelector(".hh-chat-layout > .hh-app-rail")?.innerHTML.slice(0,650),overlay:document.querySelector("#hh-host-overlay")?.innerHTML.slice(0,550),view:document.querySelector(".hh-chat-layout")?.dataset.applicationView,errors:[...document.querySelectorAll(".error-banner")].map(x=>x.textContent?.slice(0,150)),ready:document.documentElement.dataset.desktopReady})')
      throw Error(String(cause) + "\nMCP_NAV_INSPECTION " + inspection)
    })
  await until(historyButtons, buttons => !buttons[0].disabled && buttons[1].disabled,
    "MCP entered navigation stack")
  await chat.evaluate('document.querySelectorAll(".hh-titlebar-history__button")[0].click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-layout")?.dataset.applicationView'),
    value => value === "home", "Back to Home")
  await until(historyButtons, buttons => !buttons[1].disabled, "Forward navigation enabled")
  await chat.evaluate('document.querySelectorAll(".hh-titlebar-history__button")[1].click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-layout")?.dataset.applicationView'),
    value => value === "mcp", "Forward to MCP")
  await chat.evaluate('document.querySelectorAll(".hh-titlebar-history__button")[0].click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-layout")?.dataset.applicationView'),
    value => value === "home", "Back to Home again")
  console.log("HOST_TITLEBAR_BACK_FORWARD_MCP_PASS")
  if (accessMode) {
    const originalId = boot.value.selectedId
    const repositoryFile = join(temporary, "database", "ordinary-directory", originalId, "repo.json")
    const label = () => chat.evaluate('document.querySelector(".chat-composer__sandbox-label")?.textContent')
    await until(label, value => value === "Không có mạng", "Initial permission")
    await chat.evaluate('document.querySelector(".chat-composer__sandbox").click(); true')
    await until(() => chat.evaluate('document.querySelector(".composer-popover--access")?.innerText'),
      value => value?.includes("Internet đầu ra"), "Access picker")
    await chat.evaluate('([...document.querySelectorAll(".composer-popover--access button")].find(x=>x.textContent?.includes("Internet đầu ra"))).click(); true')
    await until(() => JSON.parse(readFileSync(repositoryFile, "utf8")).repository.network_access,
      value => value === "internet_client", "Native repo.json commit after menu change")
    await until(label, value => value === "Internet đầu ra", "Selected permission")
    console.log("DESKTOP_ACCESS_UI_COMMIT_PASS")

    const created = await chat.evaluate('window.desktop.request({method:"create",repositoryPath:' +
      JSON.stringify(workspace) + '})')
    if (created?.error || !created?.value?.id) throw Error("Unable to create second conversation: " + JSON.stringify(created))
    await until(() => chat.evaluate('document.querySelectorAll(".left-panel__project-conversation").length'),
      value => value >= 2, "Second conversation navigation")
    await chat.evaluate('document.querySelectorAll(".left-panel__project-conversation")[1].click(); true')
    await until(() => chat.evaluate('document.querySelector(".hh-chat-container")?.dataset.conversationId'),
      value => value === created.value.id, "Switch to second conversation")
    await until(label, value => value === "Không có mạng", "Independent second conversation access")
    await chat.evaluate('document.querySelectorAll(".left-panel__project-conversation")[0].click(); true')
    await until(() => chat.evaluate('document.querySelector(".hh-chat-container")?.dataset.conversationId'),
      value => value === originalId, "Return to original conversation")
    await until(label, value => value === "Internet đầu ra", "Restore permission after switching")
    console.log("DESKTOP_ACCESS_SWITCH_RESTORE_PASS")
    await chat.evaluate('location.reload(); true')
    await until(() => chat.evaluate('document.querySelector(".hh-chat-container")?.dataset.conversationId'),
      value => value === originalId, "Reopen Chat renderer")
    await until(label, value => value === "Internet đầu ra", "Restore permission after renderer reload")
    console.log("DESKTOP_ACCESS_RELOAD_RESTORE_PASS")
  }
  const firstConversation = boot.value.selectedId
  await chat.evaluate('document.querySelector(".left-panel__project-new-chat").click();true')
  const newConversation = await until(() => chat.evaluate(
    'document.querySelector(".hh-chat-container")?.dataset.conversationId'),
    value => !!value && value !== firstConversation, "New conversation for Host navigation")
  await until(historyButtons, buttons => !buttons[0].disabled && buttons[1].disabled,
    "Conversation recorded in history")
  await chat.evaluate('document.querySelectorAll(".hh-titlebar-history__button")[0].click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-container")?.dataset.conversationId'),
    value => value === firstConversation, "Back to previous conversation")
  await until(historyButtons, buttons => !buttons[1].disabled,
    "Forward enabled after previous conversation finishes restoring")
  await chat.evaluate('document.querySelectorAll(".hh-titlebar-history__button")[1].click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-container")?.dataset.conversationId'),
    value => value === newConversation, "Forward to newer conversation")
  await until(historyButtons, buttons => !buttons[0].disabled,
    "Back enabled after newer conversation finishes restoring")
  await chat.evaluate('document.querySelectorAll(".hh-titlebar-history__button")[0].click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-container")?.dataset.conversationId'),
    value => value === firstConversation, "Back before navigation branch replacement")
  await until(historyButtons, buttons => !buttons[1].disabled,
    "Previous conversation fully restored before starting new navigation")
  await chat.evaluate('document.querySelector(".hh-chat-layout > .hh-app-rail button.hh-app-rail__mcp").click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-layout")?.dataset.applicationView'),
    value => value === "mcp", "New navigation branch to MCP")
  if (!(await historyButtons())[1].disabled)
    throw Error("A new navigation branch did not clear Forward history")
  await chat.evaluate('document.querySelectorAll(".hh-titlebar-history__button")[0].click();true')
  await until(() => chat.evaluate('document.querySelector(".hh-chat-layout")?.dataset.applicationView'),
    value => value === "home", "Return to Home after branch replacement")
  console.log("HOST_TITLEBAR_CONVERSATION_HISTORY_PASS")
  await until(() => chat.evaluate('document.querySelector(".chat-composer__sandbox-label")?.textContent'),
    Boolean, "Restore active conversation before opening a panel")
  await chat.evaluate('document.querySelector(".chat-header__right-panel").click();true')
  const initialPanelWidth = await until(() => chat.evaluate(
    'document.getElementById("hh-host-panel-split")?.getAttribute("aria-valuenow")'),
  value => value !== null && value !== undefined, "Right Panel initial width")
  if (Number(initialPanelWidth) !== 480)
    throw Error("Right Panel did not start at its current minimum width: " + initialPanelWidth)
  console.log("HOST_RIGHT_PANEL_DEFAULT_MIN_WIDTH_PASS", initialPanelWidth)
  const panelAlignment = JSON.parse(await chat.evaluate(`JSON.stringify((() => {
    const panel=document.getElementById("hh-host-panel")?.getBoundingClientRect()
    const header=document.querySelector(".hh-chat-container .chat-header")?.getBoundingClientRect()
    return {panelTop:panel?.top,headerBottom:header?.bottom}
  })())`))
  if (panelAlignment.panelTop === undefined || panelAlignment.headerBottom === undefined ||
    Math.abs(panelAlignment.panelTop - panelAlignment.headerBottom) > 1)
    throw Error("Right Panel must begin below the Chat header: " + JSON.stringify(panelAlignment))
  console.log("HOST_RIGHT_PANEL_BELOW_CHAT_HEADER_PASS", panelAlignment)
  const splitAlignment = JSON.parse(await chat.evaluate(`JSON.stringify((() => {
    const panel=document.getElementById("hh-host-panel")?.getBoundingClientRect()
    const transcript=document.querySelector(".chat-transcript-region")?.getBoundingClientRect()
    return {panelLeft:panel?.left,transcriptRight:transcript?.right}
  })())`))
  if (splitAlignment.panelLeft === undefined || splitAlignment.transcriptRight === undefined ||
    Math.abs(splitAlignment.panelLeft - splitAlignment.transcriptRight) > 1)
    throw Error("Chat body and Right Panel must share a split edge: " + JSON.stringify(splitAlignment))
  console.log("HOST_RIGHT_PANEL_SPLIT_CHAT_BODY_PASS", splitAlignment)
  const panelCoverage = JSON.parse(await chat.evaluate(`JSON.stringify((() => {
    const panel=document.getElementById("hh-host-panel")?.getBoundingClientRect()
    const row=document.querySelector(".transcript-row--user")?.getBoundingClientRect()
    if (!panel || !row) return {rowOverlap:false}
    const overlap=row.bottom > panel.top && row.top < panel.bottom
    if (!overlap) return {rowOverlap:false}
    const y=Math.max(panel.top + 8, row.top + 8)
    const hit=document.elementFromPoint(panel.left + 8, y)
    return {rowOverlap:true,hitPanel:!!hit?.closest("#hh-host-panel")}
  })())`))
  if (panelCoverage.rowOverlap && !panelCoverage.hitPanel)
    throw Error("Pinned User transcript row escaped over the right panel: " + JSON.stringify(panelCoverage))
  console.log("HOST_RIGHT_PANEL_COVERS_PINNED_USER_PASS", panelCoverage)
  const rightDivider = () => chat.evaluate('JSON.stringify((() => {' +
    'const selectors=["#hh-host-panel"];' +
    'return selectors.map(s=>{const style=getComputedStyle(document.querySelector(s));' +
    'const node=document.getElementById("hh-host-panel-split"),line=getComputedStyle(document.querySelector(".hh-right-panel-split-line"));' +
    'const rect=node.getBoundingClientRect();' +
    'const rules=[...document.styleSheets].flatMap(sheet=>{try{return [...sheet.cssRules]}catch{return []}})' +
      '.filter(rule=>rule.selectorText?.includes("hh-right-panel-split-line")).map(rule=>rule.cssText);' +
    'return {width:line.width,color:line.backgroundColor,rules,' +
    'handleRect:{left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom},hover:node.matches(":hover"),hit:document.elementFromPoint(rect.left+rect.width/2,rect.top+100)?.id}})' +
    '})())').then(JSON.parse)
  const assertDivider = (styles, phase, hover = false) => {
    if (styles.some(style => Number.parseFloat(style.width) < 0.75 ||
      Number.parseFloat(style.width) > 1.2 || style.color !== (hover ? "rgb(56, 56, 56)" : "rgb(36, 36, 36)") ||
      hover && !style.rules.some(rule => rule.includes("56, 56, 56"))))
      throw Error("Right Panel separator changed on " + phase + ": " + JSON.stringify(styles))
  }
  assertDivider(await rightDivider(), "open")
  const panelBounds = JSON.parse(await chat.evaluate(
    'JSON.stringify(document.getElementById("hh-host-panel").getBoundingClientRect().toJSON())'))
  await chat.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: Math.round(panelBounds.left - 3), y: Math.round(panelBounds.top + 130), button: "none",
  })
  assertDivider(await until(rightDivider, styles => styles.every(style =>
    style.color === "rgb(56, 56, 56)"), "Right Panel separator hover transition"), "hover", true)
  await chat.evaluate('document.getElementById("hh-host-panel-split").focus();true')
  assertDivider(await until(rightDivider, styles => styles.every(style =>
    style.color === "rgb(56, 56, 56)"), "Right Panel separator focus transition"), "focus", true)
  console.log("HOST_RIGHT_PANEL_DIVIDER_STABLE_PASS")
  await until(() => chat.evaluate('document.querySelector("#hh-extension-catalog")?.textContent'),
    value => value?.includes("Git View"), "Installed extension catalog", 100)
  const beforeInstall = JSON.parse(await chat.evaluate('JSON.stringify({installed:document.querySelectorAll("#hh-extension-rail button[data-extension-id]").length,git:!!document.querySelector("#hh-panel-shell")})'))
  if (beforeInstall.git || beforeInstall.installed !== 0)
    throw Error("Git was hard-mounted before extension installation: " + JSON.stringify(beforeInstall))
  console.log("HOST_EXTENSIONS_DETACHED_BY_DEFAULT_PASS")
  const extensionControls = JSON.parse(await chat.evaluate(`JSON.stringify((() => {
    const catalog = document.querySelector("#hh-extension-catalog")
    const heading = catalog?.querySelector(".extension-group-heading")
    const refresh = catalog?.querySelector(".extension-icon-button")
    const install = catalog?.querySelector(".extension-install-button")
    return {catalog:!!catalog, headingBackground:heading && getComputedStyle(heading).backgroundColor,
      headingBorder:heading && getComputedStyle(heading).borderTopWidth,
      refreshBackground:refresh && getComputedStyle(refresh).backgroundColor,
      installBackground:install && getComputedStyle(install).backgroundColor,
      installBorder:install && getComputedStyle(install).borderTopWidth}
  })())`))
  if (!extensionControls.catalog || extensionControls.headingBackground !== "rgba(0, 0, 0, 0)" ||
    Number.parseFloat(extensionControls.headingBorder) < 0.75 ||
    extensionControls.refreshBackground !== "rgba(0, 0, 0, 0)" ||
    extensionControls.installBackground !== "rgb(48, 48, 48)" || extensionControls.installBorder !== "0px")
    throw Error("Extensions controls lost their reset CSS: " + JSON.stringify(extensionControls))
  const installButtonBounds = JSON.parse(await chat.evaluate(
    'JSON.stringify(document.querySelector("#hh-extension-catalog .extension-install-button").getBoundingClientRect().toJSON())'))
  await chat.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: Math.round(installButtonBounds.left + installButtonBounds.width / 2),
    y: Math.round(installButtonBounds.top + installButtonBounds.height / 2), button: "none",
  })
  const installHover = await until(() => chat.evaluate(
    'getComputedStyle(document.querySelector("#hh-extension-catalog .extension-install-button")).backgroundColor'
  ), value => value === "rgb(80, 80, 80)", "Extensions install hover transition")
  if (installHover !== "rgb(80, 80, 80)") throw Error("Extensions install hover lost its box style: " + installHover)
  console.log("HOST_EXTENSIONS_CATALOG_CSS_RESET_PASS", extensionControls)
  await chat.evaluate('([...document.querySelectorAll(".extension-entry")].find(x=>x.textContent?.includes("Git View"))).querySelector("button").click();true')
  await until(() => chat.evaluate('!!document.querySelector("#hh-extension-rail button[data-extension-id=github]")'),
    Boolean, "Install Git extension")
  const productionGitIcon = JSON.parse(await chat.evaluate('JSON.stringify((() => { const icon = document.querySelector("#hh-extension-rail button[data-extension-id=github] svg"); return { circles:[...icon.querySelectorAll("circle")].map(c=>[c.getAttribute("cx"),c.getAttribute("cy"),c.getAttribute("r")]), path:icon.querySelector("path")?.getAttribute("d") }; })())'))
  if (JSON.stringify(productionGitIcon.circles) !== JSON.stringify([["6","4","2"],["6","20","2"],["18","7","2"]]) ||
    productionGitIcon.path !== "M6 6v12M6 11h7a5 5 0 0 0 5-5")
    throw Error("Production Git extension icon geometry changed: " + JSON.stringify(productionGitIcon))
  console.log("HOST_EXTENSION_GIT_ICON_PASS")
  const savedExtensions = JSON.parse(readFileSync(join(temporary, "profile", "extensions-installed.json"), "utf8"))
  if (!savedExtensions.installed.includes("github")) throw Error("Git install did not persist")
  console.log("HOST_EXTENSIONS_INSTALL_PERSIST_PASS")
  await chat.evaluate('location.reload();true')
  await until(() => chat.evaluate('document.documentElement.dataset.desktopReady'),
    value => value === "true", "Chat Workspace settled after extension reload")
  if (await chat.evaluate('document.getElementById("hh-host-panel")?.dataset.panelPhase') === "closed")
    await chat.evaluate('document.querySelector(".chat-header__right-panel").click();true')
  await until(() => chat.evaluate('document.getElementById("hh-host-panel")?.dataset.panelPhase'),
    value => value === "ready", "Extension panel visible after reload")
  await until(() => chat.evaluate('!!document.querySelector("#hh-extension-rail button[data-extension-id=github]")'),
    Boolean, "Installed Git action after renderer reload")
  if (await chat.evaluate('!!document.querySelector("#hh-panel-shell")'))
    throw Error("Reload prematurely mounted extension UI")
  console.log("HOST_EXTENSIONS_RESTORE_ON_RELOAD_PASS")
  await chat.evaluate('(() => {' +
    'const outlet=document.getElementById("hh-extension-view");' +
    'window.__gitEarlyBoot=null;const start=performance.now();' +
    'const observer=new MutationObserver(() => {' +
      'const boot=outlet.querySelector("#hh-panel-boot");if(!boot)return;' +
      'window.__gitEarlyBoot={elapsedMs:Math.round(performance.now()-start),' +
      'aria:boot.getAttribute("aria-label"),' +
      'heavyRequested:[...document.scripts].some(s=>s.src.endsWith("/embedded.runtime.js")),' +
      'heavyMounted:!!outlet.querySelector("#hh-panel-heading .github-review-pill")};' +
      'observer.disconnect()' +
    '});observer.observe(outlet,{childList:true,subtree:true});return true' +
  '})()')
  await chat.evaluate('document.querySelector("#hh-extension-rail button[data-extension-id=github]").click();true')
  const earlyBoot = await until(() => chat.evaluate('window.__gitEarlyBoot && JSON.stringify(window.__gitEarlyBoot)'),
    Boolean, "Lightweight Git skeleton first paint").catch(async cause => {
    const details = await chat.evaluate('JSON.stringify({outlet:document.getElementById("hh-extension-view")?.innerHTML.slice(0,500),scripts:[...document.querySelectorAll("script")].map(s=>s.src),error:document.querySelector(".extension-catalog-error")?.textContent,boot:!!document.getElementById("hh-panel-boot"),heavy:!!document.querySelector("#hh-panel-heading .github-review-pill"),observer:window.__gitEarlyBoot})')
    throw Error(String(cause) + "\nGIT_EARLY_BOOT_INSPECTION " + details)
  })
  const initial = JSON.parse(earlyBoot)
  if (initial.aria !== "Đang tải giao diện Git" || initial.heavyRequested || initial.heavyMounted)
    throw Error("Heavy Git runtime loaded before first skeleton: " + earlyBoot)
  console.log("HOST_GITHUB_LIGHT_SKELETON_FIRST_PASS", initial.elapsedMs, "ms")
  const gitReady = await until(() => chat.evaluate(gitMode
    ? '!!document.querySelector("#hh-panel-heading .github-review-pill")'
    : 'document.querySelector("#hh-host-panel .github-panel-not-repo")?.textContent'), Boolean,
  "Embedded GitHub UI", 75).catch(async cause => {
    const inspection = await chat.evaluate(`JSON.stringify({
      phase:document.getElementById("hh-host-panel")?.dataset.panelPhase,
      frame:!!document.getElementById("hh-panel-shell"),
      root:document.getElementById("hh-panel-react-root")?.innerHTML.slice(0,300),
      error:document.querySelector(".error-banner")?.textContent,
      githubError:document.querySelector(".github-panel-error-banner")?.textContent,
      base:document.getElementById("hh-panel-shell")?.dataset.apiBase,
      scripts:[...document.querySelectorAll("script")].map(x=>x.src),
      styles:[...document.querySelectorAll("link")].map(x=>x.href)
    })`)
    throw Error(String(cause) + "\nGIT_MOUNT_INSPECTION " + inspection)
  })
  if (!gitMode && !gitReady.includes("không phải Git repository"))
    throw Error("Unexpected embedded panel: " + gitReady)
  if (gitMode) {
    await chat.evaluate('document.querySelector("#hh-panel-heading .github-review-pill").click();true')
    await until(() => chat.evaluate(
      '[...document.querySelectorAll(".github-review-menu-option")].some(x=>x.textContent?.trim()==="Uncommitted")'),
      Boolean, "Git scope dropdown")
    await chat.evaluate(`(() => {
      const choice=[...document.querySelectorAll(".github-review-menu-option")]
        .find(x=>x.textContent?.trim()==="Uncommitted")
      choice.click()
      return true
    })()`)
    await until(() => chat.evaluate(`JSON.stringify({
      tree:[...document.querySelectorAll("#hh-panel-tree .github-explorer-name")].map(x=>x.textContent),
      diff:!!document.querySelector("#hh-panel-diff .github-diff-code")
    })`).then(JSON.parse),
      value => value.tree.some(name => name?.includes("sample.ts")) && value.diff,
      "Embedded Git repository tree and diff")
    await chat.evaluate(`(() => {
      window.__hhTree=document.querySelector("#hh-panel-tree .github-explorer")
      window.__hhDiff=document.querySelector("#hh-panel-diff .github-diff-code")
      for (const [id, key] of [["hh-host-panel-split","ArrowRight"],["hh-panel-divider","ArrowLeft"]])
        document.getElementById(id).dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true}))
      return true
    })()`)
    const stable = JSON.parse(await chat.evaluate(`JSON.stringify({
      tree:window.__hhTree===document.querySelector("#hh-panel-tree .github-explorer"),
      diff:window.__hhDiff===document.querySelector("#hh-panel-diff .github-diff-code")
    })`))
    if (!stable.tree || !stable.diff) throw Error("Host splitters remounted Git views: " + JSON.stringify(stable))
    console.log("HOST_GITHUB_SPLITTER_STABLE_PASS", stable)
  }
  const embedded = await chat.evaluate(`JSON.stringify({
    frame:!!document.getElementById("hh-panel-shell"),
    views: ["hh-panel-heading","hh-panel-diff","hh-panel-tree"].every(id=>!!document.getElementById(id)),
    origin:document.getElementById("hh-panel-shell")?.dataset.apiBase,
    mounted:!!document.querySelector("#hh-panel-fallback .github-panel-not-repo") ||
      !!document.querySelector("#hh-panel-heading .github-review-pill")
  })`)
  const info = JSON.parse(embedded)
  if (!info.frame || !info.views || !info.origin?.startsWith("http://127.0.0.1:") ||
    !info.mounted) throw Error("GitHub did not register embedded Host views: " + embedded)
  if ((await list()).some(candidate => candidate.url.endsWith("/panel.html")))
    throw Error("GitHub still creates a separate WebContentsView")
  console.log("HOST_GITHUB_EMBEDDED_MOUNT_PASS", info)
  await chat.evaluate('document.querySelector("#hh-extension-rail button[aria-label=Extensions]").click();true')
  if (await chat.evaluate('!document.getElementById("hh-extension-view").hidden'))
    throw Error("Extensions catalog did not hide plugin view")
  await chat.evaluate('document.querySelector("#hh-extension-rail button[data-extension-id=github]").click();true')
  if (gitMode && !(await chat.evaluate(
    'window.__hhTree === document.querySelector("#hh-panel-tree .github-explorer")')))
    throw Error("Extensions catalog switch remounted Git")
  console.log("HOST_EXTENSIONS_KEEP_GIT_ON_CATALOG_TOGGLE_PASS")
  const phaseBeforeHide = await chat.evaluate('document.getElementById("hh-host-panel")?.dataset.panelPhase')
  if (phaseBeforeHide !== "ready") throw Error("Extension view was mounted but outer panel was hidden")
  await chat.evaluate('document.querySelector(".chat-header__right-panel").click();true')
  const hidden = await until(() => chat.evaluate(
    'JSON.stringify({phase:document.getElementById("hh-host-panel")?.dataset.panelPhase,' +
    'visibility:getComputedStyle(document.querySelector("#hh-host-panel .extension-content")).visibility})'
  ).then(JSON.parse), value => value.phase === "closed" && value.visibility === "hidden",
  "Hide Git Right Panel")
  if (hidden.phase !== "closed" || hidden.visibility !== "hidden")
    throw Error("Git Right Panel did not hide its content")
  await chat.evaluate('document.querySelector(".chat-header__right-panel").click();true')
  const retained = await until(() => chat.evaluate(gitMode
    ? 'window.__hhTree === document.querySelector("#hh-panel-tree .github-explorer") && window.__hhDiff === document.querySelector("#hh-panel-diff .github-diff-code")'
    : 'document.querySelector("#hh-host-panel .github-panel-not-repo")?.textContent'),
    Boolean, "Git UI after reopening")
  if (!gitMode && retained !== gitReady) throw Error("Git component was replaced across panel toggle")
  console.log("HOST_GITHUB_RETAINED_ON_TOGGLE_PASS")
  await chat.evaluate('document.querySelector("#hh-extension-rail button[aria-label=Extensions]").click();true')
  await chat.evaluate('([...document.querySelectorAll(".extension-entry")].find(x=>x.textContent?.includes("Git View"))).querySelector("button").click();true')
  await until(() => chat.evaluate('!document.querySelector("#hh-extension-rail button[data-extension-id=github]")'),
    Boolean, "Uninstall Git extension")
  const afterUninstall = JSON.parse(readFileSync(join(temporary, "profile", "extensions-installed.json"), "utf8"))
  if (afterUninstall.installed.includes("github") || await chat.evaluate('!!document.querySelector("#hh-panel-shell")'))
    throw Error("Git extension was not removed")
  console.log("HOST_EXTENSIONS_UNINSTALL_PASS")
} finally {
  chat?.socket.close()
  // On Windows force-stop ONLY the tree launched for this fixture. Killing
  // Electron alone leaves its Chat Workspace child holding the temporary DB
  // and profile open, which masks leaked processes as an EPERM cleanup warning.
  if (process.platform === "win32" && app.pid && app.exitCode === null) {
    const stopped = spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" })
    if (stopped.status !== 0) app.kill()
  } else if (app.exitCode === null) app.kill()
  if (app.exitCode === null) {
    await Promise.race([new Promise(done => app.once("exit", done)), sleep(2500)])
  }
  try { rmSync(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }) }
  catch (cause) { console.warn("Temporary Electron profile cleanup deferred:", String(cause)) }
}
