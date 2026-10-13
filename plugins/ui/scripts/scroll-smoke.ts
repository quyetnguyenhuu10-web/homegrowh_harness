/** Optional real Chromium smoke test for the Host-style 4,000-row scroll demo. */
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const chrome = process.env.HH_CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
const profile = await mkdtemp(join(tmpdir(), "hh-ui-scroll-"))
const browser = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1440,900", "about:blank"], { windowsHide: true, stdio: "ignore" })

try {
  let port = ""
  for (let attempt = 0; attempt < 100; attempt++) {
    try { port = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]!.trim(); break }
    catch { await Bun.sleep(100) }
  }
  if (!port) throw Error("Chrome debugging port unavailable")
  const page = await fetch(`http://127.0.0.1:${port}/json/new?http://localhost:3092/`, { method: "PUT" })
    .then((response) => response.json() as Promise<{ webSocketDebuggerUrl: string }>)
  const connection = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    connection.addEventListener("open", () => resolve(), { once: true })
    connection.addEventListener("error", () => reject(Error("CDP connection failed")), { once: true })
  })
  let requestId = 0
  const responses = new Map<number, (value: any) => void>()
  connection.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data))
    if (responses.has(data.id)) { responses.get(data.id)!(data); responses.delete(data.id) }
  })
  const evaluate = (expression: string): Promise<any> => new Promise((resolve, reject) => {
    const id = ++requestId
    responses.set(id, (message) => message.error || message.result?.exceptionDetails
      ? reject(Error(JSON.stringify(message.error ?? message.result.exceptionDetails)))
      : resolve(message.result?.result?.value))
    connection.send(JSON.stringify({ id, method: "Runtime.evaluate",
      params: { expression, awaitPromise: true, returnByValue: true } }))
  })
  const inspect = `(() => { const viewport = document.querySelector('.chat-transcript');
    if (!viewport) return { count: 0, ready: document.readyState, title: document.title };
    const rows = [...document.querySelectorAll('.transcript-row[data-row-id]')];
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
      el.scrollTop = ${edge === "top" ? "0" : "el.scrollHeight"};
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise((done) => setTimeout(done, 150)); return true })()`)
    return evaluate(inspect)
  }
  let start: any
  for (let i = 0; i < 50; i++) {
    start = await evaluate(inspect)
    if (start?.count === 120 && start.top > 0) break
    await Bun.sleep(100)
  }
  if (start.count !== 120 || start.first !== "scroll-971-user") throw Error(`Unexpected initial window: ${JSON.stringify(start)}`)
  const older1 = await turn("top")
  if (older1.count !== 240 || older1.first !== "scroll-941-user" || Math.abs(older1.anchor971Y - 18) > 15) {
    throw Error(`Older page lost its anchor: ${JSON.stringify(older1)}`)
  }
  const older2 = await turn("top")
  if (older2.first !== "scroll-911-user" || older2.last !== "scroll-970-reply") {
    throw Error(`Older page not trimmed correctly: ${JSON.stringify(older2)}`)
  }
  const newer = await turn("bottom")
  if (newer.first !== "scroll-941-user" || newer.last !== "scroll-1000-reply" || !newer.visible?.startsWith("scroll-969-") && !newer.visible?.startsWith("scroll-970-")) {
    throw Error(`Newer page jumped ahead: ${JSON.stringify(newer)}`)
  }
  console.log(JSON.stringify({ ok: true, start, older1, older2, newer }, null, 2))
  connection.close()
} finally {
  browser.kill()
  // Chrome has helper subprocesses on Windows; profile locks can outlive the
  // parent briefly. Cleanup errors must not hide the actual scroll result.
  await Bun.sleep(350)
  try { await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
  catch (error) { console.warn("Temporary Chrome profile is still locked:", profile, String(error)) }
}
