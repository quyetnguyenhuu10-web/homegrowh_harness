/** Optional real Chromium smoke test for the Host-style 4,000-row scroll demo. */
import { setTimeout as delay } from "node:timers/promises"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

type ScrollProbe = { count: number; first: string; last: string; top: number; max: number;
  anchor971Y: number; anchor970Y: number }
type AnchorProbe = { before: { id: string; y: number }; point: { x: number; y: number }; afterY: number }
type CdpMessage = { id: number; error?: unknown; result?: { exceptionDetails?: unknown;
  result?: { value?: unknown } } }

const chrome = process.env.HH_CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
const pageWaitMs = Number(process.env.HH_SCROLL_PAGE_WAIT_MS ?? 150)
const profile = await mkdtemp(join(tmpdir(), "hh-ui-scroll-"))
const browser = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1440,900", "about:blank"], { windowsHide: true, stdio: "ignore" })

try {
  let port = ""
  for (let attempt = 0; attempt < 100; attempt++) {
    try { port = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]!.trim(); break }
    catch { await delay(100) }
  }
  if (!port) throw Error("Chrome debugging port unavailable")
  const page = await fetch(`http://127.0.0.1:${port}/json/new?${process.env.HH_SCROLL_DEMO_URL || "http://localhost:3092/"}`, { method: "PUT" })
    .then((response) => response.json() as Promise<{ webSocketDebuggerUrl: string }>)
  const connection = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    connection.addEventListener("open", () => resolve(), { once: true })
    connection.addEventListener("error", () => reject(Error("CDP connection failed")), { once: true })
  })
  let requestId = 0
  const responses = new Map<number, (value: CdpMessage) => void>()
  connection.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data)) as CdpMessage
    if (responses.has(data.id)) { responses.get(data.id)!(data); responses.delete(data.id) }
  })
  const evaluate = <T = ScrollProbe>(expression: string): Promise<T> => new Promise((resolve, reject) => {
    const id = ++requestId
    responses.set(id, (message) => message.error || message.result?.exceptionDetails
      ? reject(Error(JSON.stringify(message.error ?? message.result?.exceptionDetails)))
      : resolve(message.result?.result?.value as T))
    connection.send(JSON.stringify({ id, method: "Runtime.evaluate",
      params: { expression, awaitPromise: true, returnByValue: true } }))
  })
  const wheel = (x: number, y: number, deltaY: number) => new Promise<void>((resolve, reject) => {
    const id = ++requestId
    responses.set(id, message => message.error ? reject(Error(JSON.stringify(message.error))) : resolve())
    connection.send(JSON.stringify({ id, method: "Input.dispatchMouseEvent", params: {
      type: "mouseWheel", x, y, deltaX: 0, deltaY, pointerType: "mouse",
    } }))
  })
  const inspect = `(() => { const viewport = document.querySelector('.chat-transcript');
    if (!viewport) return { count: 0, ready: document.readyState, title: document.title };
    const rows = [...document.querySelectorAll('.transcript-inner > .transcript-row[data-row-id]')];
    const bounds = viewport.getBoundingClientRect();
    const visible = rows.find((row) => row.getBoundingClientRect().bottom > bounds.top && row.getBoundingClientRect().top < bounds.bottom);
    const reference = document.querySelector('[data-row-id="scroll-971-user"]');
    const referenceNewer = document.querySelector('[data-row-id="scroll-970-reply"]');
    return { count: rows.length, first: rows[0]?.dataset.rowId, last: rows.at(-1)?.dataset.rowId,
      visible: visible?.dataset.rowId, top: viewport.scrollTop, max: viewport.scrollHeight - viewport.clientHeight,
      anchor971Y: reference?.getBoundingClientRect().top - bounds.top,
      anchor970Y: referenceNewer?.getBoundingClientRect().top - bounds.top } })()`
  const turn = async (edge: "top" | "bottom") => {
    await evaluate(`(async () => { const el = document.querySelector('.chat-transcript');
      // Simulate the real gesture crossing the interior before returning to a
      // boundary; the page request latch opens only after changing page.
      el.scrollTop = el.scrollHeight * .5;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise(done => setTimeout(done, 35));
      el.scrollTop = ${edge === "top" ? "0" : "el.scrollHeight"};
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise((done) => setTimeout(done, ${pageWaitMs})); return true })()`)
    return evaluate(inspect)
  }
  let start: ScrollProbe | undefined
  for (let i = 0; i < 50; i++) {
    start = await evaluate(inspect)
    if (start?.count === 120 && start.top > 0) break
    await delay(100)
  }
  if (!start || start.count !== 120 || start.first !== "scroll-971-user") throw Error(`Unexpected initial window: ${JSON.stringify(start)}`)
  // 40 input events hit the same boundary while one slow page is in flight.
  // They must not queue pages 2, 3, ... behind the first request.
  await evaluate(`(async () => { const el=document.querySelector('.chat-transcript');
    el.scrollTop=0; el.dispatchEvent(new Event('scroll', {bubbles:true}));
    for(let i=0;i<40;i++) el.dispatchEvent(new WheelEvent('wheel',
      {deltaY:-120, bubbles:true, cancelable:true}));
    await new Promise(done=>setTimeout(done, ${pageWaitMs})); return true })()`)
  const older1 = await evaluate(inspect)
  if (older1.count !== 240 || older1.first !== "scroll-941-user" || Math.abs(older1.anchor971Y - 18) > 15) {
    throw Error(`Older page lost its anchor: ${JSON.stringify(older1)}`)
  }
  await delay(130)
  const stillOnePage = await evaluate(inspect)
  if (stillOnePage.first !== older1.first || stillOnePage.last !== older1.last)
    throw Error(`Repeated boundary input queued extra pages: ${JSON.stringify(stillOnePage)}`)
  const older2 = await turn("top")
  if (older2.first !== "scroll-911-user" || older2.last !== "scroll-970-reply") {
    throw Error(`Older page not trimmed correctly: ${JSON.stringify(older2)}`)
  }
  const deepOlder = []
  for (let pageIndex = 3; pageIndex <= 9; pageIndex++) {
    const state = await turn("top")
    const expected = `scroll-${971 - 30 * pageIndex}-user`
    if (state.first !== expected) throw Error(`Older page ${pageIndex} skipped: expected ${expected}, got ${JSON.stringify(state)}`)
    deepOlder.push(state)
  }
  // Enter the prefetch zone with an actual wheel gesture, not an artificial
  // jump to the old 6px boundary. The following 480px must remain continuous
  // while a newer page is mounted and the old beginning is trimmed.
  const newerAnchor = await evaluate<AnchorProbe>(`(async () => { const el = document.querySelector('.chat-transcript');
    el.scrollTop = el.scrollHeight - el.clientHeight - 800;
    await new Promise(done => setTimeout(done, 75));
    const viewport = el.getBoundingClientRect();
    const rows = [...el.querySelectorAll('.transcript-inner > .transcript-row[data-row-id]')];
    const anchor = rows.find(row => row.getBoundingClientRect().bottom > viewport.top && row.getBoundingClientRect().top < viewport.bottom);
    const before = { id: anchor?.dataset.rowId, y: anchor?.getBoundingClientRect().top - viewport.top };
    return { before, first: rows[0]?.dataset.rowId, last: rows.at(-1)?.dataset.rowId,
      scrollTop: el.scrollTop, max: el.scrollHeight - el.clientHeight,
      point: { x: Math.round(viewport.left + 60), y: Math.round(viewport.top + 120) } };
  })()`)
  await wheel(newerAnchor.point.x, newerAnchor.point.y, 480)
  await delay(pageWaitMs + 200)
  newerAnchor.afterY = await evaluate(`(() => { const el = document.querySelector('.chat-transcript');
    const retained = [...el.querySelectorAll('.transcript-inner > .transcript-row[data-row-id]')]
      .find(row => row.dataset.rowId === ${JSON.stringify(newerAnchor.before.id)});
    return retained?.getBoundingClientRect().top - el.getBoundingClientRect().top;
  })()`)
  const newer = await evaluate(inspect)
  if (newer.first !== "scroll-731-user" || newer.last !== "scroll-790-reply"
    || newer.top <= 0 || newer.max - newer.top <= 32) {
    throw Error(`Newer page jumped ahead or failed to shift thumb inward: ${JSON.stringify({ newer, deepOlder: deepOlder.at(-1) })}`)
  }
  if (!newerAnchor.before.id || !Number.isFinite(newerAnchor.afterY)
    || Math.abs(newerAnchor.before.y - 480 - newerAnchor.afterY) > 3) {
    throw Error(`Newer page lost the reading anchor: ${JSON.stringify(newerAnchor)}`)
  }
  const deepNewer = [{ first: newer.first, last: newer.last, scrollFraction: Number((newer.top / newer.max).toFixed(3)) }]
  for (let pageIndex = 2; pageIndex <= 8; pageIndex++) {
    const state = await turn("bottom")
    const expected = `scroll-${701 + 30 * pageIndex}-user`
    if (state.first !== expected) throw Error(`Newer page ${pageIndex} skipped: expected ${expected}, got ${JSON.stringify(state)}`)
    if (state.top <= 0 || state.max - state.top <= 32)
      throw Error(`Newer page ${pageIndex} did not restore the thumb into the content: ${JSON.stringify(state)}`)
    deepNewer.push({ first: state.first, last: state.last, scrollFraction: Number((state.top / state.max).toFixed(3)) })
  }
  console.log(JSON.stringify({ ok: true, start, older1, older2, deepOlder: deepOlder.map(item => ({first:item.first, last:item.last})), newer, newerAnchor, deepNewer }, null, 2))
  connection.close()
} finally {
  browser.kill()
  // Chrome has helper subprocesses on Windows; profile locks can outlive the
  // parent briefly. Cleanup errors must not hide the actual scroll result.
  await delay(350)
  try { await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
  catch (error) { console.warn("Temporary Chrome profile is still locked:", profile, String(error)) }
}
