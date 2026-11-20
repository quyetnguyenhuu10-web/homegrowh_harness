/** Real-Chromium smoke test for the demo-only input tuning modes. */
import { setTimeout as delay } from "node:timers/promises"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

type ScrollProbe = { count: number; first?: string; mode?: string; top: number; max: number;
  point: { x: number; y: number }; metrics?: string; error?: string }
type CdpMessage = { id: number; error?: unknown; result?: { exceptionDetails?: unknown;
  result?: { value?: unknown } } }

const chrome = process.env.HH_CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
const profile = await mkdtemp(join(tmpdir(), "hh-scroll-lab-"))
const browser = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1440,900", "about:blank"],
{ windowsHide: true, stdio: "ignore" })

try {
  let port = ""
  for (let attempt = 0; attempt < 80; attempt++) {
    try { port = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]!.trim(); break }
    catch { await delay(100) }
  }
  if (!port) throw Error("Chrome debugging port unavailable")
  const page = await fetch(`http://127.0.0.1:${port}/json/new?http://127.0.0.1:3097/`, { method: "PUT" })
    .then(response => response.json() as Promise<{ webSocketDebuggerUrl: string }>)
  const connection = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    connection.addEventListener("open", () => resolve(), { once: true })
    connection.addEventListener("error", () => reject(Error("CDP connection failed")), { once: true })
  })
  let serial = 0
  const pending = new Map<number, (value: CdpMessage) => void>()
  connection.addEventListener("message", event => {
    const message = JSON.parse(String(event.data)) as CdpMessage
    const handler = pending.get(message.id)
    if (handler) { pending.delete(message.id); handler(message) }
  })
  const call = (method: string, params: object) => new Promise<CdpMessage["result"]>((resolve, reject) => {
    const id = ++serial
    pending.set(id, message => message.error || message.result?.exceptionDetails
      ? reject(Error(JSON.stringify(message.error ?? message.result?.exceptionDetails)))
      : resolve(message.result))
    connection.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = (expression: string): Promise<ScrollProbe> =>
    call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      .then(result => result?.result?.value as ScrollProbe)
  const inspect = `(() => { const v=document.querySelector('.chat-transcript');
    if (!v) return null; const box=v.getBoundingClientRect();
    const visible=[...v.querySelectorAll('.transcript-inner > .transcript-row[data-row-id], .transcript-inner > .tool-group[data-row-id]')]
      .find(row => row.getBoundingClientRect().bottom > box.top && row.getBoundingClientRect().top < box.bottom);
    return { count: document.querySelectorAll('.transcript-row[data-row-id]').length,
      first: document.querySelector('.transcript-row[data-row-id]')?.dataset.rowId,
      top: v.scrollTop, max: v.scrollHeight - v.clientHeight,
      visible: visible?.dataset.rowId,
      visibleY: visible ? visible.getBoundingClientRect().top - box.top : null,
      point: { x: Math.round(box.left+20), y: Math.round(box.top+90) },
      mode: [...document.querySelectorAll('.md-demo-scroll-profiles button')]
        .find(button=>button.getAttribute('aria-pressed')==='true')?.textContent,
      metrics: document.querySelector('.md-demo-scroll-metrics')?.textContent } })()`
  let initial: ScrollProbe | null = null
  for (let i = 0; i < 60; i++) {
    initial = await evaluate(inspect)
    if (initial?.count >= 120 && initial.mode === "Production") break
    await delay(100)
  }
  if (!initial || initial.count < 120 || initial.first !== "scroll-971-user")
    throw Error(`Unexpected demo window: ${JSON.stringify(initial)}`)

  const results: Array<{ mode: string; travel: number; metrics?: string }> = []
  for (const [index, name] of ["Production", "Chromium native", "Easing 140 ms"].entries()) {
    console.log("Checking", name, await evaluate(inspect))
    const clicked = await evaluate(`(() => { const buttons=document.querySelectorAll('.md-demo-scroll-profiles button');
      const v=document.querySelector('.chat-transcript');
      if (!v || !buttons[${index}]) return { error: 'profile missing', buttons: buttons.length, html: document.body.innerText.slice(0, 250) };
      v.scrollTop=v.scrollHeight;
      buttons[${index}].click();
      return { clicked: ${index}, buttons: buttons.length };
    })()`)
    if (clicked.error) throw Error(JSON.stringify(clicked))
    await delay(150)
    const before = await evaluate(inspect)
    await call("Input.dispatchMouseEvent", { type: "mouseWheel", ...before.point,
      deltaX: 0, deltaY: -420, pointerType: "mouse" })
    await delay(300)
    const after = await evaluate(inspect)
    if (after.mode !== name || after.top >= before.top - 10 || after.count < 120)
      throw Error(`Scroll ${name} failed: ${JSON.stringify({ before, after })}`)
    results.push({ mode: name, travel: Math.round(before.top-after.top), metrics: after.metrics })
  }

  // The demo still delegates page requests and anchor restoration to production.
  await evaluate(`(() => { const v=document.querySelector('.chat-transcript');
    v.scrollTop=0; v.dispatchEvent(new Event('scroll', { bubbles: true })); })()`)
  await delay(250)
  const pageState = await evaluate(inspect)
  if (pageState.count < 240 || pageState.first !== "scroll-941-user")
    throw Error(`Production paging broken in tuned mode: ${JSON.stringify(pageState)}`)
  await evaluate(`(() => { const v=document.querySelector('.chat-transcript');
    document.querySelectorAll('.md-demo-scroll-profiles button')[0].click();
    v.scrollTop=0; v.dispatchEvent(new Event('scroll', { bubbles: true })); })()`)
  await delay(300)
  const older2 = await evaluate(inspect)
  await evaluate(`(() => { const v=document.querySelector('.chat-transcript');
    v.scrollTop=v.scrollHeight; v.dispatchEvent(new Event('scroll', { bubbles: true })); })()`)
  await delay(500)
  const newer = await evaluate(inspect)
  console.log(JSON.stringify({ ok: true, initial, results, pageState, older2, newer }, null, 2))
  connection.close()
} finally {
  browser.kill()
  await delay(350)
  try { await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
  catch (error) { console.warn("Temporary Chrome profile is still locked:", profile, String(error)) }
}
