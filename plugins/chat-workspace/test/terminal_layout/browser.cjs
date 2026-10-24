const { app, BrowserWindow } = require("electron")
const { resolve } = require("node:path")

const audit = process.env.HH_TERMINAL_LAYOUT_AUDIT
if (!audit) throw Error("Missing isolated terminal layout fixture directory")
app.setPath("userData", resolve(audit, "profile"))

let window
async function run() {
  await app.whenReady()
  window = new BrowserWindow({ show: false, width: 900, height: 520,
    webPreferences: { offscreen: true, backgroundThrottling: false } })
  const web = window.webContents
  await window.loadFile(resolve(audit, "index.html"))
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await web.executeJavaScript("!!document.querySelector('.terminal-run-tool .shell-tool__summary')")) break
    await new Promise(done => setTimeout(done, 30))
  }
  const inspect = async selector => web.executeJavaScript(`(async () => {
    const button = document.querySelector(${JSON.stringify(selector)})
    if (!button) throw Error("Missing disclosure")
    button.click()
    const samples = []
    for (let frame = 0; frame < 18; frame++) {
      await new Promise(done => requestAnimationFrame(done))
      const terminal = document.querySelector(".terminal-tool__viewport")
      const scroll = document.querySelector(".chat-transcript")
      const activity = document.querySelector(".activity-row")
      samples.push({ height: terminal?.getBoundingClientRect().height ?? 0,
        status: activity?.getBoundingClientRect().top ?? 0,
        distance: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop })
    }
    return samples
  })()`)
  const terminal = await inspect(".terminal-run-tool .shell-tool__summary")
  // Xterm processes its first write asynchronously; one initial viewport
  // frame may legitimately grow from the default single row to the content.
  // Only a *continuing* size oscillation indicates a FitAddon feedback loop.
  const heights = terminal.slice(2).map(sample => sample.height)
  const swing = Math.max(...heights) - Math.min(...heights)
  if (swing > 3) throw Error("Terminal viewport fed its height into FitAddon: " + JSON.stringify(heights))
  if (terminal.at(-1).height < 250) throw Error("Terminal lost output rows: " + JSON.stringify(heights))
  if (terminal.at(-1).distance > 2) throw Error("Expanded terminal stopped following transcript bottom")
  await inspect(".terminal-run-tool .shell-tool__summary")
  await inspect(".tool-row.shell-tool:not(.terminal-run-tool) .shell-tool__summary")
  const shell = await web.executeJavaScript(`({
    expanded: !!document.querySelector(".shell-tool:not(.terminal-run-tool)[data-expanded=true]"),
    status: !!document.querySelector(".activity-row"),
    read: !!document.querySelector(".read-tool"),
  })`)
  if (!shell.expanded || !shell.status || !shell.read) throw Error("Shell/Read/status remounted or disappeared")
  await inspect(".terminal-run-tool .shell-tool__summary")
  window.setContentSize(1080, 520)
  const resize = await web.executeJavaScript(`new Promise(async done => {
    const samples = []
    for (let frame = 0; frame < 15; frame++) {
      await new Promise(next => requestAnimationFrame(next))
      samples.push(document.querySelector(".terminal-tool__viewport")?.getBoundingClientRect().height ?? 0)
    }
    done(samples)
  })`)
  if (resize.at(-1) < 250 || Math.max(...resize.slice(2)) - Math.min(...resize.slice(2)) > 3)
    throw Error("Terminal width resize restarted the height feedback loop: " + JSON.stringify(resize))
  const writeSizes = await web.executeJavaScript(`(async () => {
    const writes = [...document.querySelectorAll(".terminal-run-tool")].slice(1, 3)
    if (writes.length !== 2) throw Error("Missing TerminalWrite fixtures")
    for (const row of writes) row.querySelector(".shell-tool__summary").click()
    for (let index = 0; index < 24; index++) await new Promise(done => requestAnimationFrame(done))
    const measure = row => {
      const viewport = row.querySelector(".terminal-tool__viewport")
      return { height: viewport.getBoundingClientRect().height,
        scrollWidth: viewport.scrollWidth, clientWidth: viewport.clientWidth,
        scrollLeft: viewport.scrollLeft, viewport }
    }
    const short = measure(writes[0])
    const long = measure(writes[1])
    long.viewport.scrollLeft = long.viewport.scrollWidth
    return { short: { height: short.height, scrollWidth: short.scrollWidth, clientWidth: short.clientWidth },
      long: { height: long.height, scrollWidth: long.scrollWidth,
        clientWidth: long.clientWidth, scrolled: long.viewport.scrollLeft > 0 } }
  })()`)
  if (writeSizes.short.height < 40 || writeSizes.short.height > 100)
    throw Error("Short TerminalWrite did not shrink to its actual row count: " + JSON.stringify(writeSizes))
  if (writeSizes.short.scrollWidth > writeSizes.short.clientWidth + 2)
    throw Error("Short TerminalWrite has a spurious horizontal scrollbar: " + JSON.stringify(writeSizes))
  if (writeSizes.long.scrollWidth <= writeSizes.long.clientWidth + 50 || !writeSizes.long.scrolled)
    throw Error("Long TerminalWrite is wrapping or clipping instead of scrolling horizontally: " + JSON.stringify(writeSizes))
  const pipeScreen = await web.executeJavaScript(`(async () => {
    const rows = [...document.querySelectorAll('.terminal-run-tool')]
    const pipe = rows.at(-1)
    pipe.querySelector('.shell-tool__summary').click()
    for (let frame = 0; frame < 24; frame++) await new Promise(done => requestAnimationFrame(done))
    return { text: pipe.querySelector('.xterm-rows')?.textContent ?? '',
      height: pipe.querySelector('.terminal-tool__viewport')?.getBoundingClientRect().height ?? 0 }
  })()`)
  if (!pipeScreen.text.includes("PIPE_COLOR_SENTINEL") || pipeScreen.height < 40)
    throw Error("Pipe-backed alternate-screen probes hid valid output: " + JSON.stringify(pipeScreen))
  console.log("PASS: TerminalRun height stabilizes and TerminalWrite dynamically shrinks/scrolls horizontally")
}
run().catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => { window?.destroy(); app.exit(process.exitCode || 0) })
