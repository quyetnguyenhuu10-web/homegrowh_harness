import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:net"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"

// Separate opt-in desktop integration test: no changes to the user's repo,
// model credentials, active conversations or existing Electron windows.
const project = resolve(import.meta.dirname, "../../..")
const desktop = resolve(project, "host/desktop")
const temporary = mkdtempSync(join(tmpdir(), "hh-panel-e2e-"))
const workspace = join(temporary, "workspace")
mkdirSync(workspace)
const heavy = process.argv.includes("--heavy-diff")
const sample = value => heavy
  ? Array.from({ length: 1500 }, (_, index) =>
    `export const item_${index} = ${value + index};`).join("\n") + "\n"
  : `export const sample = ${value};\n`
const sleep = (ms) => new Promise(done => setTimeout(done, ms))
const git = (args, cwd = workspace) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true })
  if (result.status !== 0) throw Error(`git ${args.join(" ")}: ${result.stderr}`)
}
git(["init", "-b", "main"])
writeFileSync(join(workspace, "sample.ts"), sample(1))
git(["add", "sample.ts"])
git(["-c", "user.name=PanelTest", "-c", "user.email=panel@invalid.test", "commit", "-m", "initial"])
git(["checkout", "-b", "feature"])
writeFileSync(join(workspace, "sample.ts"), sample(2))
const alternateRepo = join(temporary, "another-repository")
mkdirSync(alternateRepo)
git(["init", "-b", "main"], alternateRepo)
writeFileSync(join(alternateRepo, "other.ts"), "export const other = 1;\n")
git(["add", "other.ts"], alternateRepo)
git(["-c", "user.name=PanelTest", "-c", "user.email=panel@invalid.test",
  "commit", "-m", "another initial"], alternateRepo)
git(["checkout", "-b", "feature"], alternateRepo)
writeFileSync(join(alternateRepo, "other.ts"), "export const other = 2;\n")
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const probe = createServer()
await new Promise((resolveListen, rejectListen) => {
  probe.once("error", rejectListen)
  probe.listen(0, "127.0.0.1", resolveListen)
})
const debugPort = probe.address().port
await new Promise(done => probe.close(done))
const fixtureEntry = join(temporary, "panel-entry.cjs")
writeFileSync(fixtureEntry, `const {app}=require("electron");
app.on("web-contents-created",(_event,contents)=>{
  contents.setBackgroundThrottling(false);
  contents.once("did-finish-load",()=>{
    if(!contents.getURL().endsWith("/panel.html"))return;
    let pending=false;
    const timer=setInterval(async()=>{
      if(contents.isDestroyed()){clearInterval(timer);return;}
      if(pending)return;
      pending=true;
      try{await contents.capturePage({x:0,y:0,width:1,height:1},{stayHidden:false,stayAwake:true});}
      catch(error){console.error("Fixture compositor:",error);}
      finally{pending=false;}
    },40);
    contents.once("destroyed",()=>clearInterval(timer));
  });
});
require(${JSON.stringify(resolve(desktop,"dist/main.cjs"))});`)
const child = spawn(installedExecutable("job_owner.exe"), [
  "--", resolve(desktop, "node_modules/electron/dist/electron.exe"), fixtureEntry, `--remote-debugging-port=${debugPort}`, "--hidden",
  "--workspace", workspace, "--profile", join(temporary, "profile"),
  "--db-root", join(temporary, "database"),
], { cwd: desktop, windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"] })
let diagnostics = ""
for (const stream of [child.stdout, child.stderr]) {
  stream?.on("data", data => { diagnostics = (diagnostics + String(data)).slice(-12000) })
}

async function until(read, matches, label, tries = 180) {
  let last
  for (let i = 0; i < tries; i++) {
    last = await read().catch(() => undefined)
    if (last !== undefined && matches(last)) return last
    await sleep(190)
  }
  throw Error(`${label} timed out: ${JSON.stringify(last)}\n${diagnostics}`)
}
const targets = async () => await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })
  let next = 0
  return {
    socket,
    send(method, params) {
      return new Promise((done, fail) => {
        const id = ++next
        const handle = event => {
          const packet = JSON.parse(event.data)
          if (packet.id !== id) return
          clearTimeout(timeout)
          socket.removeEventListener("message", handle)
          if (packet.error || packet.result?.exceptionDetails)
            fail(Error(JSON.stringify(packet).slice(0, 1200)))
          else done(packet.result)
        }
        const timeout = setTimeout(() => {
          socket.removeEventListener("message", handle)
          fail(Error("CDP evaluation timed out"))
        }, 12000)
        socket.addEventListener("message", handle)
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    async evaluate(expression) {
      const result = await this.send("Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true })
      return result?.result?.value
    },
  }
}

try {
  const isChat = target => target.type === "page" &&
    target.title === "Homegrowth Harness" &&
    /^http:\/\/127\.0\.0\.1:\d+\//.test(target.url) && target.url.endsWith("/index.html")
  const chatTarget = await until(targets, list => list.some(isChat), "Chat renderer")
  const chat = await connect(chatTarget.find(isChat))
  const button = '.chat-header__right-panel'
  await until(() => chat.evaluate(`!!document.querySelector("${button}")`), Boolean, "Chat header panel icon")
  await chat.evaluate(`document.querySelector("${button}").click(); true`)
  // The Host-owned placeholder must exist without waiting for Plugin Service,
  // Git discovery, HTML loading or the child renderer's first paint.
  const initialPanel = await until(() => chat.evaluate(`JSON.stringify({
    slot: !!document.querySelector(".hh-right-panel-slot"),
    placeholder: !!document.querySelector(".hh-plugin-placeholder[aria-busy='true']"),
    headerWidth: document.querySelector(".chat-header")?.getBoundingClientRect().width,
    transcriptWidth: document.querySelector(".chat-transcript-region")?.getBoundingClientRect().width,
    composerWidth: document.querySelector(".composer-area")?.getBoundingClientRect().width,
    placeholderToolbarBorder: getComputedStyle(document.querySelector(".hh-plugin-placeholder__toolbar")).borderBottomWidth,
    chatBackground: getComputedStyle(document.querySelector(".hh-chat-container")).backgroundColor,
    slotBackground: getComputedStyle(document.querySelector(".hh-right-panel-slot")).backgroundColor,
    placeholderBackground: getComputedStyle(document.querySelector(".hh-plugin-placeholder")).backgroundColor,
    placeholderToolbarBackground: getComputedStyle(document.querySelector(".hh-plugin-placeholder__toolbar")).backgroundColor,
    columns: document.querySelectorAll(".hh-plugin-placeholder__columns > div").length
  })`).then(JSON.parse), result => result.slot && result.placeholder,
  "Immediate right-panel skeleton", 15)
  if (initialPanel.columns !== 2 || initialPanel.headerWidth < 600 ||
    initialPanel.placeholderToolbarBorder !== "0px" ||
    initialPanel.chatBackground !== "rgb(16, 16, 16)" ||
    initialPanel.slotBackground !== initialPanel.chatBackground ||
    initialPanel.placeholderBackground !== initialPanel.chatBackground ||
    initialPanel.placeholderToolbarBackground !== initialPanel.chatBackground ||
    initialPanel.transcriptWidth < 300 || initialPanel.composerWidth < 300)
    throw Error(`Initial panel skeleton/header layout failed: ${JSON.stringify(initialPanel)}`)
  console.log("IMMEDIATE_PLACEHOLDER_PASS", initialPanel)
  const borderStyles = async () => await chat.evaluate(`JSON.stringify((() => {
    const read = selector => getComputedStyle(document.querySelector(selector))
    return { nav: read(".left-panel").borderRightWidth,
      chat: read(".chat-transcript-region").borderRightWidth,
      composer: read(".composer-area").borderRightWidth,
      handle: read(".hh-right-panel-split").borderLeftWidth,
      pseudo: getComputedStyle(document.querySelector(".hh-right-panel-split"), "::after").content }
  })())`).then(JSON.parse)
  const pixelWidth = value => Number.parseFloat(value)
  const idleBorder = await borderStyles()
  const navBorder = pixelWidth(idleBorder.nav)
  if (!(navBorder > 0 && navBorder <= 1.2) ||
    Math.abs(pixelWidth(idleBorder.chat) - navBorder) > 0.1 ||
    Math.abs(pixelWidth(idleBorder.composer) - navBorder) > 0.1 ||
    pixelWidth(idleBorder.handle) !== 0 ||
    !["none", "normal"].includes(idleBorder.pseudo))
    throw Error(`Right separator does not match navigation owner: ${JSON.stringify(idleBorder)}`)
  const placeholderSlot = await chat.evaluate(
    'JSON.stringify(document.querySelector(".hh-right-panel-slot").getBoundingClientRect().toJSON())').then(JSON.parse)
  await chat.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: Math.round(placeholderSlot.left - 3),
    y: Math.round(placeholderSlot.top + 130), button: "none",
  })
  const hoverBorder = await borderStyles()
  if (pixelWidth(hoverBorder.chat) < navBorder * 1.5 ||
    pixelWidth(hoverBorder.composer) < navBorder * 1.5)
    throw Error(`Right separator hover does not own the real border: ${JSON.stringify(hoverBorder)}`)
  await chat.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: Math.round(placeholderSlot.left - 40),
    y: Math.round(placeholderSlot.top + 130), button: "none",
  })
  const restoredBorder = await borderStyles()
  if (Math.abs(pixelWidth(restoredBorder.chat) - navBorder) > 0.1 ||
    Math.abs(pixelWidth(restoredBorder.composer) - navBorder) > 0.1)
    throw Error(`Right separator did not return to idle: ${JSON.stringify(restoredBorder)}`)
  console.log("REAL_BORDER_HOVER_PASS", { idleBorder, hoverBorder, restoredBorder })
  const isGitPanel = target => /^http:\/\/127\.0\.0\.1:\d+\//.test(target.url) && target.url.endsWith("/panel.html")
  const panelTarget = await until(targets, list => list.some(isGitPanel), "Plugin WebContentsView")
  const panel = await connect(panelTarget.find(isGitPanel))
  await until(() => panel.evaluate('!!document.querySelector("#hh-panel-shell")'),
    Boolean, "Git panel initial render")
  const pluginBootBackground = await panel.evaluate(`(() => {
    const boot = document.createElement("div")
    boot.className = "github-panel-boot"
    document.body.append(boot)
    const background = getComputedStyle(boot).backgroundColor
    boot.remove()
    return background
  })()`)
  if (pluginBootBackground !== initialPanel.chatBackground)
    throw Error(`Plugin skeleton differs from Chat background: ${pluginBootBackground}`)
  console.log("GITHUB_SKELETON_BACKGROUND_PASS", pluginBootBackground)
  const details = await until(() => panel.evaluate(`JSON.stringify({
    title: document.querySelector(".github-review-pill")?.textContent,
    names: [...document.querySelectorAll(".github-explorer-name")].map(e => e.textContent),
    error: document.querySelector(".github-review-error")?.textContent
  })`).then(JSON.parse), result => result.names.includes("sample.ts"), "GitHub panel data")
  if (details.error) throw Error(details.error)
  const gitToolbarBorder = await panel.evaluate(
    'getComputedStyle(document.querySelector(".github-review-toolbar")).borderBottomWidth')
  if (gitToolbarBorder !== "0px")
    throw Error(`GitHub toolbar still draws a horizontal separator: ${gitToolbarBorder}`)
  await until(() => chat.evaluate(`(() => {
    const slot=document.querySelector(".hh-right-panel-slot")
    return slot?.dataset.panelPhase === "ready" &&
      getComputedStyle(document.querySelector(".hh-plugin-placeholder")).display === "none"
  })()`), Boolean, "Host hides its skeleton when Git is ready")
  const slotBounds = await chat.evaluate('JSON.stringify(document.querySelector(".hh-right-panel-slot")?.getBoundingClientRect().toJSON())').then(JSON.parse)
  const headerBounds = await chat.evaluate(`JSON.stringify((() => {
    const rect = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON()
    return { header: rect(".chat-header"), button: rect(".chat-header__right-panel"),
      chat: rect(".hh-chat-pane"), transcript: rect(".chat-transcript-region"),
      composer: rect(".composer-area"), scroll: rect(".chat-transcript"),
      message: rect(".empty-chat") }
  })())`).then(JSON.parse)
  const panelBounds = await panel.evaluate(`JSON.stringify((() => {
    const rect = selector => {
      const element = document.querySelector(selector)
      return element ? element.getBoundingClientRect().toJSON() : null
    }
    return {
      width: window.innerWidth, height: window.innerHeight, nodeAccess: typeof require,
      splitDisplay: getComputedStyle(document.querySelector("#hh-panel-main")).display,
      diff: rect("#hh-panel-diff"), tree: rect("#hh-panel-tree"),
      explorer: rect(".github-explorer"), code: rect(".github-diff-view")
    }
  })())`).then(JSON.parse)
  if (!slotBounds || Math.abs(panelBounds.width - slotBounds.width) > 3 ||
    Math.abs(panelBounds.height - slotBounds.height) > 3 || panelBounds.nodeAccess !== "undefined")
    throw Error(`Plugin renderer geometry/isolation failed: ${JSON.stringify({ slotBounds, panelBounds })}`)
  await until(() => panel.evaluate("!!document.querySelector('.github-diff-code')"), Boolean,
    "Pierre renderer for short diff file")
  const renderedColors = await panel.evaluate(`JSON.stringify((() => {
    const el = document.querySelector('.github-diff-code')
    const root = el?.shadowRoot
    const pick = node => node ? {
      tag: node.tagName, bg: getComputedStyle(node).backgroundColor,
      diffsBg: getComputedStyle(node).getPropertyValue('--diffs-bg').trim(),
      darkBg: getComputedStyle(node).getPropertyValue('--diffs-dark-bg').trim(),
      height: node.getBoundingClientRect().height
    } : null
    return {host: pick(el), shadow: !!root,
      root:pick(root?.querySelector('[data-file],[data-diff]')),
      code:pick(root?.querySelector('[data-code],pre,code')),
      children:root ? [...root.children].map(n=>n.tagName).slice(0,12) : [],
      backgrounds:root ? [...root.querySelectorAll('*')].map(n=>{
        const box=n.getBoundingClientRect(), style=getComputedStyle(n)
        return { tag:n.tagName, attrs:[...n.attributes].map(a=>a.name).slice(0,5),
          bg:style.backgroundColor, width:Math.round(box.width),height:Math.round(box.height) }
      }).filter(n=>n.width>90 && n.height>3 && ![
        'rgba(0, 0, 0, 0)', 'rgb(16, 16, 16)'
      ].includes(n.bg)).slice(0,12) : [] }
  })())`).then(JSON.parse)
  console.log('DIFF_BACKGROUND_DIAGNOSTIC', renderedColors)
  if (!headerBounds?.header || !headerBounds.button || !headerBounds.chat ||
    headerBounds.header.width < 600 ||
    Math.abs(headerBounds.header.left - headerBounds.chat.left) > 3 ||
    Math.abs(headerBounds.header.right - slotBounds.right) > 3 ||
    Math.abs(headerBounds.header.bottom - slotBounds.top) > 3 ||
    headerBounds.button.right > headerBounds.header.right ||
    headerBounds.header.right - headerBounds.button.right > 35)
    throw Error(`Detached Chat Header: ${JSON.stringify({ headerBounds, slotBounds })}`)
  if (!headerBounds.transcript || !headerBounds.composer || !headerBounds.scroll ||
    headerBounds.transcript.width < 320 || headerBounds.composer.width < 320 ||
    headerBounds.transcript.right > slotBounds.left + 2 ||
    headerBounds.composer.right > slotBounds.left + 2 ||
    headerBounds.scroll.width < 300 ||
    headerBounds.transcript.height < 250 || headerBounds.composer.height < 40)
    throw Error(`Right Panel obscures the conversation: ${JSON.stringify({ headerBounds, slotBounds })}`)
  const composerLayout = await chat.evaluate(`JSON.stringify((() => {
    const rect = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON()
    const area = document.querySelector('.composer-area')
    return { area: rect('.composer-area'), composer: rect('.chat-composer'),
      input: rect('.chat-composer__input'), footer: rect('.chat-composer__footer'),
      send: rect('.chat-composer__send'), sandbox: rect('.chat-composer__sandbox'),
      model: rect('.chat-composer__model-cluster'),
      paddingLeft: getComputedStyle(area).paddingLeft }
  })())`).then(JSON.parse)
  if (!composerLayout.composer || !composerLayout.input || !composerLayout.footer ||
    composerLayout.composer.width < 250 ||
    composerLayout.composer.left < composerLayout.area.left ||
    composerLayout.composer.right > composerLayout.area.right ||
    composerLayout.send?.right > composerLayout.composer.right + 1 ||
    composerLayout.model?.right > composerLayout.composer.right + 1)
    throw Error(`Composer collapsed or controls overflow when Git opens: ${JSON.stringify(composerLayout)}`)
  console.log("COMPOSER_PRESERVED_PASS", composerLayout)
  if (slotBounds.width < 480 || panelBounds.splitDisplay !== "flex" ||
    !panelBounds.diff || !panelBounds.tree || !panelBounds.explorer || !panelBounds.code ||
    panelBounds.diff.width < 250 || panelBounds.tree.width < 190 ||
    Math.abs(panelBounds.tree.left - panelBounds.diff.right) > 3 ||
    Math.abs(panelBounds.tree.top - panelBounds.diff.top) > 3 ||
    panelBounds.explorer.width < 200 || panelBounds.explorer.height < 150)
    throw Error(`GitHub two-column Diff | Tree layout failed: ${JSON.stringify({ slotBounds, panelBounds })}`)
  console.log("OPEN_PANEL_PASS", details)
  console.log("HEADER_ALIGNMENT_PASS", { header: headerBounds.header, button: headerBounds.button,
    panelSlot: slotBounds })
  console.log("PANEL_GEOMETRY_PASS", panelBounds)
  console.log("GITHUB_TOOLBAR_BORDER_PASS", gitToolbarBorder)
  // An oversized persisted resize preference must not cover the chat again.
  const extreme = await chat.evaluate(`JSON.stringify((() => {
    document.querySelector(".hh-chat-layout").style.setProperty("--hh-right-panel-width", "4000px")
    const slot = document.querySelector(".hh-right-panel-slot").getBoundingClientRect()
    const scroll = document.querySelector(".chat-transcript-region").getBoundingClientRect()
    const composer = document.querySelector(".composer-area").getBoundingClientRect()
    return { slotWidth: slot.width, freeChat: slot.left - scroll.left,
      transcriptRight: scroll.right, composerRight: composer.right, slotLeft: slot.left }
  })())`).then(JSON.parse)
  if (extreme.freeChat < 310 || extreme.transcriptRight > extreme.slotLeft + 2 ||
    extreme.composerRight > extreme.slotLeft + 2)
    throw Error(`Oversized Right Panel eclipses Chat: ${JSON.stringify(extreme)}`)
  await chat.evaluate('document.querySelector(".hh-chat-layout").style.removeProperty("--hh-right-panel-width")')
  console.log("CHAT_PRESERVED_DURING_RESIZE_PASS", extreme)
  await panel.evaluate(`(() => {
    const tree = document.querySelector(".github-explorer")
    const code = document.querySelector(".github-diff-code")
    const diff = code?.shadowRoot
    window.__gitSplitAudit = {
      tree, code, treeChanges: 0, codeChanges: 0,
      treeObserver: new MutationObserver(entries => {
        window.__gitSplitAudit.treeChanges += entries.filter(e => e.type === "childList").length
      }),
      codeObserver: new MutationObserver(entries => {
        window.__gitSplitAudit.codeChanges += entries.filter(e => e.type === "childList").length
      })
    }
    window.__gitSplitAudit.treeObserver.observe(tree, {childList:true, subtree:true})
    if (diff) window.__gitSplitAudit.codeObserver.observe(diff, {childList:true, subtree:true})
    return true
  })()`)
  // Resize the plugin viewport independently, as the outer Chat | Git split
  // would. The Explorer width must not bounce when only the Host slot changes.
  const readSplit = () => panel.evaluate(`JSON.stringify((() => {
    const explorer = document.querySelector(".github-review-tree-panel").getBoundingClientRect()
    const divider = document.querySelector("#hh-panel-divider").getBoundingClientRect()
    return { viewport: window.innerWidth, explorerWidth: explorer.width,
      dividerToRight: window.innerWidth - divider.x }
  })())`).then(JSON.parse)
  const beforeSplit = await readSplit()
  await chat.evaluate(`(() => {
    const handle = document.querySelector(".hh-right-panel-split")
    for (let i=0;i<4;i++) handle.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowRight",bubbles:true}))
  })(); true`)
  const resizedSlot = await chat.evaluate('document.querySelector(".hh-right-panel-slot").getBoundingClientRect().width')
  await until(() => panel.evaluate("window.innerWidth"), value => Math.abs(value - resizedSlot) < 1,
    "Native outer panel resize", 50)
  const afterSplit = await readSplit()
  await chat.evaluate(`(() => {
    const handle = document.querySelector(".hh-right-panel-split")
    for (let i=0;i<4;i++) handle.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowLeft",bubbles:true}))
  })(); true`)
  await until(() => panel.evaluate("window.innerWidth"), value => value === beforeSplit.viewport,
    "Restore native panel width", 50)
  if (Math.abs(beforeSplit.explorerWidth - afterSplit.explorerWidth) > 2 ||
    Math.abs(beforeSplit.dividerToRight - afterSplit.dividerToRight) > 2)
    throw Error(`Explorer splitter jumped when only Chat | Git resized: ${JSON.stringify({beforeSplit,afterSplit})}`)
  console.log("EXPLORER_SPLIT_STAYS_FIXED_PASS", { beforeSplit, afterSplit })
  // Exercise the grabbed offset away from either clamp, so a three-pixel
  // jump cannot be hidden by the maximum-width constraint.
  await chat.evaluate(`(() => {
    const handle = document.querySelector(".hh-right-panel-split")
    for (let i=0;i<3;i++) handle.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowRight",bubbles:true}))
  })(); true`)
  await sleep(80)
  const startingSlot = await chat.evaluate('JSON.stringify(document.querySelector(".hh-right-panel-slot").getBoundingClientRect().toJSON())').then(JSON.parse)
  const dragY = Math.round(startingSlot.top + 140)
  const dragX = Math.round(startingSlot.left - 3)
  const liveSamples = []
  await chat.evaluate(`(() => {
    const slot = document.querySelector(".hh-right-panel-slot")
    const transcript = document.querySelector(".chat-transcript-region")
    const a = window.__splitFrameAudit = {frames:0, mismatches:[], live:true}
    const frame = () => {
      if (!a.live) return
      const gap = slot.getBoundingClientRect().left - transcript.getBoundingClientRect().right
      a.frames++
      if (Math.abs(gap) > 1) a.mismatches.push(gap)
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })(); true`)
  await panel.evaluate(`(() => {
    window.__splitVisibility = []
    document.addEventListener("visibilitychange", () => window.__splitVisibility.push(document.hidden))
  })(); true`)
  await chat.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: dragX, y: dragY, button: "none" })
  await chat.send("Input.dispatchMouseEvent", { type: "mousePressed", x: dragX, y: dragY,
    button: "left", buttons: 1, clickCount: 1 })
  for (const offset of [0, 15, 35, 65, 95, 120, 95, 65, 35, 15, 0]) {
    await chat.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: dragX + offset, y: dragY, button: "left", buttons: 1,
    })
    await sleep(35)
    liveSamples.push({ offset, slot: await chat.evaluate(
      'document.querySelector(".hh-right-panel-slot").getBoundingClientRect().width'),
      explorer: await panel.evaluate(
        'document.querySelector(".github-review-tree-panel").getBoundingClientRect().width'),
      splitRight: await panel.evaluate(
        'window.innerWidth - document.querySelector("#hh-panel-divider").getBoundingClientRect().x') })
  }
  await chat.send("Input.dispatchMouseEvent", { type: "mouseReleased",
    x: dragX, y: dragY, button: "left", buttons: 0, clickCount: 1 })
  console.log("LIVE_SPLITTER_DRAG_SAMPLES", liveSamples)
  const frameAudit = await chat.evaluate(`(() => {
    const a = window.__splitFrameAudit
    a.live = false
    return {frames:a.frames, mismatches:a.mismatches}
  })()`)
  const hiddenDuringDrag = await panel.evaluate('window.__splitVisibility.some(Boolean)')
  console.log("SPLIT_FRAME_AUDIT", {frameAudit, hiddenDuringDrag})
  if (!frameAudit.frames || frameAudit.mismatches.length || hiddenDuringDrag)
    throw Error(`Split flickered between frames: ${JSON.stringify({frameAudit,hiddenDuringDrag})}`)
  if (Math.abs(liveSamples.at(-1).slot - startingSlot.width) > 1)
    throw Error("Returning to the grabbed position changed the split width")
  const afterOuterDrag = await panel.evaluate(`JSON.stringify((() => {
    const a = window.__gitSplitAudit
    return { treeSame:document.querySelector(".github-explorer") === a.tree,
      codeSame:document.querySelector(".github-diff-code") === a.code,
      treeChanges:a.treeChanges, codeChanges:a.codeChanges }
  })())`).then(JSON.parse)
  if (!afterOuterDrag.treeSame || !afterOuterDrag.codeSame)
    throw Error(`Outer split remounted Git content: ${JSON.stringify(afterOuterDrag)}`)
  console.log("OUTER_SPLIT_RENDER_AUDIT", afterOuterDrag)
  // Resize only Git's own separator. Its parent review state must not reconcile
  // either content subtree, including the Pierre shadow root and Arborist rows.
  await panel.evaluate(`(() => {
    const a = window.__gitSplitAudit
    a.treeChanges = 0
    a.codeChanges = 0
  })(); true`)
  await panel.evaluate('document.querySelector("#hh-panel-divider").focus(); true')
  const innerWidths = []
  for (const key of ["ArrowLeft", "ArrowLeft", "ArrowLeft", "ArrowRight", "ArrowRight", "ArrowRight"]) {
    await panel.evaluate(`document.querySelector("#hh-panel-divider")
      .dispatchEvent(new KeyboardEvent("keydown", {key:${JSON.stringify(key)}, bubbles:true})); true`)
    await sleep(35)
    innerWidths.push(await panel.evaluate(
      'document.querySelector(".github-review-tree-panel").getBoundingClientRect().width'))
  }
  await panel.evaluate(`(() => {
    window.__innerPointerEvents = []
    for (const type of ["pointerdown","pointermove","pointerup","lostpointercapture"])
      document.addEventListener(type, event => window.__innerPointerEvents.push({type,
        target:event.target.className, x:event.clientX, y:event.clientY, buttons:event.buttons}))
  })(); true`)
  const innerStart = await panel.evaluate(`(() => {
    const rect = document.querySelector("#hh-panel-divider").getBoundingClientRect()
    return {x:Math.round(rect.left+1), y:Math.round(rect.top+130),
      width:document.querySelector(".github-review-tree-panel").getBoundingClientRect().width}
  })()`)
  await panel.send("Input.dispatchMouseEvent", {type:"mouseMoved", x:innerStart.x, y:innerStart.y, button:"none"})
  await panel.send("Input.dispatchMouseEvent", {type:"mousePressed", x:innerStart.x, y:innerStart.y,
    button:"left", buttons:1, clickCount:1})
  const innerPointerWidths = []
  for (const offset of [0, -20, -40, -20, 0]) {
    await panel.send("Input.dispatchMouseEvent", {type:"mouseMoved", x:innerStart.x+offset, y:innerStart.y,
      button:"left", buttons:1})
    await sleep(35)
    const width = await panel.evaluate('document.querySelector(".github-review-tree-panel").getBoundingClientRect().width')
    innerPointerWidths.push(width)
    if (Math.abs(width - (innerStart.width - offset)) > 1)
      throw Error(`Explorer jumped away from the grabbed point: ${JSON.stringify({offset,width,innerStart,events:await panel.evaluate("window.__innerPointerEvents")})}`)
  }
  await panel.send("Input.dispatchMouseEvent", {type:"mouseReleased", x:innerStart.x, y:innerStart.y,
    button:"left", buttons:0, clickCount:1})
  console.log("INNER_SPLIT_POINTER_STABLE_PASS", innerPointerWidths)
  const afterInnerDrag = await panel.evaluate(`JSON.stringify((() => {
    const a = window.__gitSplitAudit
    return { treeSame:document.querySelector(".github-explorer") === a.tree,
      codeSame:document.querySelector(".github-diff-code") === a.code,
      treeChanges:a.treeChanges, codeChanges:a.codeChanges }
  })())`).then(JSON.parse)
  if (innerWidths.slice(1, 3).some((width,index) => Math.abs(width-innerWidths[index]-16) > 1) ||
    innerWidths.slice(3).some((width,index) => Math.abs(width-innerWidths[index+2]+16) > 1))
    throw Error(`Inner splitter drifts across directions: ${JSON.stringify(innerWidths)}`)
  if (Math.max(...innerWidths)-Math.min(...innerWidths) < 30 ||
    !afterInnerDrag.treeSame || !afterInnerDrag.codeSame ||
    afterInnerDrag.treeChanges > 0 || afterInnerDrag.codeChanges > 0)
    throw Error(`Inner splitter reconciled Git content: ${JSON.stringify({innerWidths,afterInnerDrag})}`)
  console.log("INNER_SPLIT_CONTENT_ISOLATION_PASS", {innerWidths,afterInnerDrag})
  for (const [key, selector, minimum] of [
    ["Home", "#hh-panel-tree", 240],
    ["End", "#hh-panel-diff", 180],
  ]) {
    await panel.evaluate(`document.querySelector("#hh-panel-divider")
      .dispatchEvent(new KeyboardEvent("keydown", {key:${JSON.stringify(key)},bubbles:true})); true`)
    const width = await panel.evaluate(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().width`)
    if (Math.abs(width-minimum) > 1)
      throw Error(`Split CSS and interaction disagree at ${key}: ${width}`)
  }
  console.log("INNER_SPLIT_LIMITS_MATCH_CSS_PASS")
  await panel.evaluate(`(() => {
    window.__gitSplitAudit.treeObserver.disconnect()
    window.__gitSplitAudit.codeObserver.disconnect()
    return true
  })()`)
  const persistedDragWidth = await chat.evaluate(
    'window.localStorage.getItem("hh.ui.rightPanel.width")')
  if (Math.abs(Number(persistedDragWidth) - liveSamples.at(-1).slot) > 2)
    throw Error(`Completed drag did not persist the right-panel width: ${persistedDragWidth}`)
  if (Math.max(...liveSamples.map(x=>x.slot)) - Math.min(...liveSamples.map(x=>x.slot)) < 50)
    throw Error("The Chat | Git split failed to respond to actual pointer drags")
  if (Math.max(...liveSamples.map(x=>x.explorer)) - Math.min(...liveSamples.map(x=>x.explorer)) > 2)
    throw Error("Explorer width jumped during actual Chat | Git pointer drag")
  await chat.evaluate('document.querySelector(".chat-composer__input").focus(); true')
  await chat.send("Input.insertText", { text: "Unsent MCP overlay regression draft" })
  await until(() => chat.evaluate(
    'document.querySelector(".chat-composer__input").value'),
  value => value === "Unsent MCP overlay regression draft", "Unsent chat draft before MCP switch")
  await chat.evaluate(`(() => {
    window.__overlayChat = document.querySelector(".hh-chat-container")
    window.__overlayComposer = document.querySelector(".chat-composer")
    window.__overlayTranscript = document.querySelector(".chat-transcript-region")
    window.__overlayGitSlot = document.querySelector(".hh-right-panel-slot")
  })(); true`)
  const overlayGitTarget = panelTarget.find(isGitPanel).id
  await chat.evaluate('document.querySelector("button.hh-app-rail__mcp").click(); true')
  await until(() => chat.evaluate(`!!document.querySelector(
    '.hh-application-view:not([hidden]) .hh-mcp-workspace__add')`),
  Boolean, "MCP overlay painted over Home")
  const overlayCheck = await chat.evaluate(`JSON.stringify((() => ({
    sameChat: document.querySelector(".hh-chat-container") === window.__overlayChat,
    sameComposer: document.querySelector(".chat-composer") === window.__overlayComposer,
    sameTranscript: document.querySelector(".chat-transcript-region") === window.__overlayTranscript,
    sameGitSlot: document.querySelector(".hh-right-panel-slot") === window.__overlayGitSlot,
    chatInert: document.querySelector(".hh-chat-pane").inert,
    homeNavigationHidden: getComputedStyle(document.querySelector(".left-panel-host")).visibility === "hidden",
    homeChatHidden: getComputedStyle(document.querySelector(".hh-chat-pane")).visibility === "hidden",
    route: document.querySelector(".hh-chat-layout").dataset.applicationView,
    overlayLevel: Number(getComputedStyle(document.querySelector(".hh-application-view")).zIndex),
    gitLevel: Number(getComputedStyle(document.querySelector(".hh-right-panel-slot")).zIndex),
    covered: [110, 540, 990, 1260].every(x =>
      document.querySelector(".hh-application-view").contains(document.elementFromPoint(x, 210))),
    conversationButtonCovered: (() => {
      const button = document.querySelector(".left-panel__conversation-menu-button")
      const rect = button.getBoundingClientRect()
      const front = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
      return { covered: document.querySelector(".hh-application-view").contains(front),
        top:front?.className ?? front?.tagName, homeZ:getComputedStyle(button.parentElement).zIndex }
    })(),
    homeReachable: (() => {
      const home = document.querySelector("button.hh-app-rail__home"), r = home.getBoundingClientRect()
      return home.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })(),
  }))())`).then(JSON.parse)
  if (!overlayCheck.sameChat || !overlayCheck.sameComposer || !overlayCheck.sameTranscript ||
    !overlayCheck.sameGitSlot || !overlayCheck.chatInert ||
    !overlayCheck.homeNavigationHidden || !overlayCheck.homeChatHidden ||
    overlayCheck.route !== "mcp" ||
    overlayCheck.overlayLevel <= overlayCheck.gitLevel || !overlayCheck.covered ||
    !overlayCheck.conversationButtonCovered.covered || !overlayCheck.homeReachable)
    throw Error(`Opening MCP remounted Home: ${JSON.stringify(overlayCheck)}`)
  if (!(await targets()).some(target => target.id === overlayGitTarget))
    throw Error("Opening MCP destroyed the Git plugin WebContentsView")
  const addCoordinates = await chat.evaluate(`JSON.stringify((() => {
    const box = document.querySelector(".hh-mcp-workspace__add").getBoundingClientRect()
    return {x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2)}
  })())`).then(JSON.parse)
  await chat.send("Input.dispatchMouseEvent", { type: "mousePressed",
    ...addCoordinates, button: "left", buttons: 1, clickCount: 1 })
  await chat.send("Input.dispatchMouseEvent", { type: "mouseReleased",
    ...addCoordinates, button: "left", buttons: 0, clickCount: 1 })
  await until(() => chat.evaluate('!!document.querySelector(".hh-panel-mcp")'),
    Boolean, "MCP overlay receives pointer interaction")
  await chat.evaluate('document.querySelector(\'[placeholder="Tên máy chủ MCP"]\').focus(); true')
  await chat.send("Input.insertText", { text: "Unsent MCP form draft" })
  await until(() => chat.evaluate(
    'document.querySelector(\'[placeholder="Tên máy chủ MCP"]\')?.value'),
  value => value === "Unsent MCP form draft", "Unsent MCP form draft")
  await chat.evaluate(`(() => {
    window.__overlayMcp = document.querySelector(".hh-mcp-workspace")
    window.__overlayMcpForm = document.querySelector(".hh-panel-mcp")
    document.querySelector("button.hh-app-rail__home").click()
  })(); true`)
  await until(() => chat.evaluate(
    'document.querySelector(".hh-application-view")?.dataset.hostView === "home" && !document.querySelector(".hh-mcp-workspace")'),
  Boolean, "MCP content unmounted while Host overlay frame remains")
  const restoredHome = await chat.evaluate(`JSON.stringify({
    sameChat:document.querySelector(".hh-chat-container") === window.__overlayChat,
    sameComposer:document.querySelector(".chat-composer") === window.__overlayComposer,
    sameTranscript:document.querySelector(".chat-transcript-region") === window.__overlayTranscript,
    sameGitSlot:document.querySelector(".hh-right-panel-slot") === window.__overlayGitSlot,
    mcpUnmounted:!document.querySelector(".hh-mcp-workspace"),
    formUnmounted:!document.querySelector(".hh-panel-mcp"),
    draft:document.querySelector(".chat-composer__input").value,
    chatInert:document.querySelector(".hh-chat-pane").inert,
    homeNavigationVisible:getComputedStyle(document.querySelector(".left-panel-host")).visibility === "visible",
    homeChatVisible:getComputedStyle(document.querySelector(".hh-chat-pane")).visibility === "visible",
    route:document.querySelector(".hh-chat-layout").dataset.applicationView
  })`).then(JSON.parse)
  if (!restoredHome.sameChat || !restoredHome.sameComposer || !restoredHome.sameTranscript ||
    !restoredHome.sameGitSlot || !restoredHome.mcpUnmounted || !restoredHome.formUnmounted ||
    restoredHome.draft !== "Unsent MCP overlay regression draft" ||
    restoredHome.chatInert || !restoredHome.homeNavigationVisible ||
    !restoredHome.homeChatVisible || restoredHome.route !== "home")
    throw Error(`Returning Home remounted the existing view: ${JSON.stringify(restoredHome)}`)
  await chat.evaluate('document.querySelector("button.hh-app-rail__mcp").click(); true')
  await until(() => chat.evaluate(
    '!!document.querySelector(".hh-application-view .hh-mcp-workspace")'),
  Boolean, "Remount MCP workspace over persistent Home")
  const recreatedMcp = await chat.evaluate(`JSON.stringify({
    newWorkspace:document.querySelector(".hh-mcp-workspace") !== window.__overlayMcp,
    formerFormGone:!document.querySelector(".hh-panel-mcp"),
    chatUnchanged:document.querySelector(".hh-chat-container") === window.__overlayChat
  })`).then(JSON.parse)
  if (!recreatedMcp.newWorkspace || !recreatedMcp.formerFormGone || !recreatedMcp.chatUnchanged)
    throw Error(`MCP overlay did not remount cleanly: ${JSON.stringify(recreatedMcp)}`)
  await chat.evaluate('document.querySelector("button.hh-app-rail__home").click(); true')
  console.log("MCP_OVERLAY_HOME_AND_GIT_RETAINED_PASS", { overlayCheck, restoredHome })
  const initialConversation = await chat.evaluate(
    'window.desktop.request({method:"bootstrap"}).then(r => r.value.selectedId)')
  const initialPluginTarget = panelTarget.find(isGitPanel).id
  await chat.evaluate('document.querySelector(".left-panel__project-new-chat").click(); true')
  await until(() => chat.evaluate(
    'window.desktop.request({method:"bootstrap"}).then(r => r.value.selectedId)'),
  id => !!id && id !== initialConversation, "Switch conversation in same repository")
  if (!(await chat.evaluate('!!document.querySelector(".hh-right-panel-slot")')))
    throw Error("Git panel disappeared when switching conversations in the same repository")
  const sameRepoTargets = await targets()
  if (!sameRepoTargets.some(target => target.id === initialPluginTarget))
    throw Error("Git WebContentsView was destroyed when only the conversation changed")
  await until(() => panel.evaluate(
    'document.querySelector(".github-review-pill")?.textContent'),
  Boolean, "Git view retained on conversation switch")
  console.log("SAME_REPO_PANEL_PRESERVED_PASS")

  const secondRepoConversation = await chat.evaluate(
    `window.desktop.request({method:"create",repositoryPath:${JSON.stringify(alternateRepo)}}).then(r=>r.value.id)`)
  await until(() => chat.evaluate(`[...document.querySelectorAll(".left-panel__project-group")]
    .some(el => el.getAttribute("data-project-path") === ${JSON.stringify(alternateRepo)})`),
  Boolean, "New repository in conversation navigation")
  await chat.evaluate(`[...document.querySelectorAll(".left-panel__project-group")]
    .find(el => el.getAttribute("data-project-path") === ${JSON.stringify(alternateRepo)})
    .querySelector(".left-panel__project-conversation").click(); true`)
  await until(() => chat.evaluate(
    'window.desktop.request({method:"bootstrap"}).then(r => r.value.selectedId)'),
  id => id === secondRepoConversation, "Switch conversation to different repository")
  await until(() => chat.evaluate('!!document.querySelector(".hh-right-panel-slot")'),
  Boolean, "Git slot remains mounted during repository switch")
  const switchedTarget = await until(targets, list => list.some(target =>
    isGitPanel(target) && target.id !== initialPluginTarget),
  "Git panel loaded for new repository")
  const freshPanel = await connect(switchedTarget.find(target =>
    isGitPanel(target) && target.id !== initialPluginTarget))
  await until(() => freshPanel.evaluate(
    '[...document.querySelectorAll(".github-explorer-name")].map(n=>n.textContent)'),
  names => names.includes("other.ts"), "Git data from the new repository")
  if (!(await chat.evaluate('!!document.querySelector(".hh-right-panel-slot")')))
    throw Error("Git panel disappeared after switching repository")
  freshPanel.socket.close()
  console.log("OTHER_REPO_GIT_RELOADED_PASS")
  await chat.evaluate(`document.querySelector("${button}").click(); true`)
  await until(() => chat.evaluate(
    'document.querySelector(".hh-right-panel-slot")?.dataset.panelPhase === "closed"'),
    Boolean, "Close panel without destroying Host frame")
  console.log("CLOSE_PANEL_PASS")
  const restored = await chat.evaluate(`JSON.stringify({
    header: document.querySelector(".chat-header")?.getBoundingClientRect().width,
    transcript: document.querySelector(".chat-transcript-region")?.getBoundingClientRect().width,
    composer: document.querySelector(".composer-area")?.getBoundingClientRect().width
  })`).then(JSON.parse)
  if (Math.abs(restored.header - restored.transcript) > 2 ||
    Math.abs(restored.header - restored.composer) > 2)
    throw Error(`Chat did not restore after closing Right Panel: ${JSON.stringify(restored)}`)
  panel.socket.close()
  await chat.evaluate(`document.querySelector("${button}").click(); true`)
  await until(() => chat.evaluate(
    'document.querySelector(".hh-right-panel-slot")?.dataset.panelPhase !== "closed"'),
    Boolean, "Reopen panel")
  const again = await until(targets, list => list.some(isGitPanel), "Reopened renderer")
  if (!again.length) throw Error("Panel failed to reopen")
  await chat.evaluate(`document.querySelector("${button}").click(); true`)
  await until(() => chat.evaluate(
    'document.querySelector(".hh-right-panel-slot")?.dataset.panelPhase === "closed"'),
    Boolean, "Close reopened panel")
  console.log("REOPEN_PANEL_PASS")
  chat.socket.close()
} finally {
  if (!child.killed) child.kill()
  await Promise.race([new Promise(done => child.once("exit", done)), sleep(1500)])
  console.log("E2E_FIXTURE", temporary, "DIAGNOSTICS", diagnostics.slice(-1600))
  try { rmSync(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 }) }
  catch (cause) { console.warn("Fixture cleanup deferred:", String(cause)) }
}
