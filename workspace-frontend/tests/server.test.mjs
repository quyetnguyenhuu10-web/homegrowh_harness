import assert from "node:assert/strict"
import { test } from "node:test"
import http from "node:http"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { startWorkspaceFrontend } from "../server.mjs"

const token = "a".repeat(64)
async function fixture(t, ackTimeoutMs = 1000, onApi, vendorGrants) {
  const dir = await mkdtemp(join(tmpdir(), "hh-frontend-"))
  await writeFile(join(dir, "index.html"), "<html>workspace</html>")
  await writeFile(join(dir, "app.js"), "export {}")
  const calls = []
  const upstream = http.createServer((req, res) => {
    calls.push({ url: req.url, headers: req.headers, method: req.method })
    if (onApi && req.url === "/chat/api") {
      void onApi(req, res)
      return
    }
    if (req.url === "/chat/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.write("data: first\n\n")
      return
    }
    if (req.url === "/chat/directory?path=redirect") {
      res.writeHead(302, { Location: "http://127.0.0.1:1/private" })
      return res.end()
    }
    req.pipe(res)
  })
  await new Promise(done => upstream.listen(0, "127.0.0.1", done))
  const app = await startWorkspaceFrontend({ workspaceUrl: "http://127.0.0.1:" + upstream.address().port + "/chat/index.html",
    assets: dir, controlToken: token, ackTimeoutMs, vendorGrants })
  t.after(async () => {
    await app.close()
    await new Promise(done => { upstream.close(done); upstream.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  })
  const page = await fetch(app.url)
  assert.equal(page.status, 200)
  assert.equal(await page.text(), "<html>workspace</html>")
  const cookie = page.headers.get("set-cookie").split(";")[0]
  const cap = new URL(app.url).searchParams.get("cap")
  const path = "/workspace-control/navigation"
  const auth = { Authorization: "Bearer " + token }
  const rendererHeaders = { Cookie: cookie, Origin: app.origin }
  const hostGet = () => fetch(app.origin + path, { headers: auth })
  const hostSet = visible => fetch(app.origin + path, { method: "POST",
    headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ visible }) })
  const ack = value => fetch(app.origin + path + "/ack?cap=" + cap, { method: "POST",
    headers: { ...rendererHeaders, "Content-Type": "application/json" }, body: JSON.stringify(value) })
  const events = async () => {
    const abort = new AbortController()
    const response = await fetch(app.origin + "/workspace-control/events?cap=" + cap,
      { headers: rendererHeaders, signal: abort.signal })
    assert.equal(response.status, 200)
    const reader = response.body.getReader()
    let text = ""
    return { abort, next: async () => {
      while (!text.includes("\n\n")) {
        const data = await reader.read()
        assert.equal(data.done, false)
        text += Buffer.from(data.value).toString("utf8")
      }
      const end = text.indexOf("\n\n")
      const event = JSON.parse(text.slice(6, end))
      text = text.slice(end + 2)
      return event
    } }
  }
  return { ...app, calls, cookie, cap, auth, rendererHeaders, hostGet, hostSet, ack, events,
    workspaceUrl: "http://127.0.0.1:" + upstream.address().port, assets: dir }
}

test("parent publishes independent authenticated documents sharing one renderer session", async t => {
  const f = await fixture(t)
  const chat = new URL(f.url)
  const nav = new URL(f.navigationUrl)
  assert.equal(chat.pathname, "/chat-container.html")
  assert.equal(nav.pathname, "/navigation.html")
  assert.equal(chat.origin, f.origin)
  assert.equal(nav.origin, f.origin)
  assert.equal(chat.search, nav.search)
  assert.deepEqual([...chat.searchParams], [["hh_workspace_frontend", "1"], ["embedded", "1"], ["cap", f.cap]])
  // Node fetch forces Sec-Fetch-Mode to cors. Use a raw HTTP request to
  // exercise the server's actual top-level navigation boundary.
  const crossSite = (url, mode) => new Promise((done, reject) => {
    http.get(url, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": mode } }, async response => {
      try {
        const chunks = []
        for await (const chunk of response) chunks.push(chunk)
        done({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString() })
      } catch (cause) { reject(cause) }
    }).on("error", reject)
  })
  for (const documentUrl of [chat, nav]) {
    const response = await crossSite(documentUrl, "navigate")
    assert.equal(response.status, 200)
    assert.equal(response.text, "<html>workspace</html>")
    assert.equal(response.headers["set-cookie"][0].split(";")[0], f.cookie)
    assert.equal(response.headers["referrer-policy"], "no-referrer")
    assert.equal((await crossSite(documentUrl, "cors")).status, 403)
    for (const mutate of [
      url => { url.search = "" },
      url => url.searchParams.delete("embedded"),
      url => url.searchParams.set("hh_workspace_frontend", "0"),
      url => url.searchParams.set("cap", "b".repeat(64)),
      url => url.searchParams.append("cap", f.cap),
      url => url.searchParams.append("embedded", "1"),
      url => url.searchParams.append("unexpected", "1"),
    ]) {
      const invalid = new URL(documentUrl)
      mutate(invalid)
      const denied = await fetch(invalid, { headers: f.rendererHeaders })
      assert.equal(denied.status, 403)
      assert.equal(denied.headers.get("set-cookie"), null)
    }
  }
  const legacy = new URL(chat)
  legacy.pathname = "/index.html"
  const combined = await fetch(legacy)
  assert.equal(combined.status, 200)
  assert.equal(await combined.text(), "<html>workspace</html>")
  assert.equal(combined.headers.get("set-cookie").split(";")[0], f.cookie)
  assert.equal((await fetch(f.origin + "/app.js", { headers: { Cookie: f.cookie } })).status, 200)
  assert.equal((await fetch(f.origin + "/app.js", { headers: { Cookie: f.cookie, "Sec-Fetch-Site": "cross-site" } })).status, 403)
  assert.equal(f.calls.length, 0)
})

test("navigation succeeds only on exact renderer ACK; stale and concurrent requests fail", async t => {
  const f = await fixture(t)
  assert.equal((await f.hostGet()).status, 503)
  const stream = await f.events()
  assert.deepEqual(await stream.next(), { revision: 0, visible: true })
  assert.equal((await f.hostGet()).status, 503)
  assert.equal((await f.ack({ revision: 0, visible: true })).status, 200)
  assert.deepEqual(await (await f.hostGet()).json(), { revision: 0, visible: true })
  let completed = false
  const request = f.hostSet(false).then(value => { completed = true; return value })
  const event = await stream.next()
  assert.deepEqual(event, { revision: 1, visible: false })
  assert.equal(completed, false)
  assert.equal((await f.hostSet(true)).status, 409)
  assert.equal((await f.ack({ revision: 0, visible: false })).status, 409)
  assert.equal((await f.ack({ revision: 1, visible: true })).status, 409)
  assert.equal(completed, false)
  assert.equal((await f.ack(event)).status, 200)
  assert.deepEqual(await (await request).json(), event)
  assert.equal((await f.ack(event)).status, 409)
  stream.abort.abort()
})

test("deadline closes stream and reconnect requires fresh revision", async t => {
  const f = await fixture(t, 100)
  const first = await f.events()
  await f.ack(await first.next())
  const request = f.hostSet(false)
  assert.deepEqual(await first.next(), { revision: 1, visible: false })
  assert.equal((await request).status, 504)
  assert.equal((await f.hostGet()).status, 503)
  const second = await f.events()
  assert.deepEqual(await second.next(), { revision: 2, visible: true })
  assert.equal((await f.ack({ revision: 1, visible: false })).status, 409)
  assert.equal((await f.ack({ revision: 2, visible: true })).status, 200)
  assert.equal((await f.hostGet()).status, 200)
  second.abort.abort()
})

test("disconnect while pending fails without success", async t => {
  const f = await fixture(t)
  const stream = await f.events()
  await f.ack(await stream.next())
  const request = f.hostSet(false)
  await stream.next()
  stream.abort.abort()
  assert.equal((await request).status, 503)
})

test("strict proxy scope preserves streaming, query, and renderer origin", async t => {
  const f = await fixture(t)
  const post = await fetch(f.origin + "/api", { method: "POST",
    headers: { ...f.rendererHeaders, "Content-Type": "application/json", Authorization: "Bearer secret", Accept: "text/event-stream" },
    body: "{}" })
  assert.equal(await post.text(), "{}")
  assert.equal(f.calls[0].url, "/chat/api")
  assert.equal(f.calls[0].headers.origin, new URL("http://" + f.calls[0].headers.host).origin)
  assert.equal(f.calls[0].headers.authorization, undefined)
  assert.equal(f.calls[0].headers.cookie, undefined)
  const abort = new AbortController()
  const response = await fetch(f.origin + "/events", { headers: { Cookie: f.cookie, "Last-Event-ID": "42" }, signal: abort.signal })
  assert.equal(response.headers.get("content-type"), "text/event-stream")
  const reader = response.body.getReader()
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: first\n\n")
  assert.equal(f.calls[1].headers["last-event-id"], "42")
  abort.abort()
  assert.equal((await fetch(f.origin + "/directory?path=redirect", { headers: f.rendererHeaders })).status, 502)
  assert.equal((await fetch(f.origin + "/v1/models", { headers: f.rendererHeaders })).status, 404)
  assert.equal((await fetch(f.origin + "/private/directory", { headers: f.rendererHeaders })).status, 404)
  assert.equal(f.calls.length, 3)
})

test("invalid origin, capability, path, and control JSON rejected", async t => {
  const f = await fixture(t)
  assert.equal((await fetch(f.origin + "/index.html")).status, 403)
  assert.equal((await fetch(f.origin + "/app.js", { headers: { Cookie: f.cookie } })).status, 200)
  assert.equal((await fetch(f.origin + "/events")).status, 403)
  assert.equal((await fetch(f.origin + "/api", { method: "POST", headers: { Cookie: f.cookie, Origin: "http://evil.test" } })).status, 403)
  assert.equal((await fetch(f.origin + "/workspace-control/events?cap=" + f.cap, { headers: { Origin: f.origin } })).status, 403)
  assert.equal((await fetch(f.origin + "/workspace-control/navigation", { headers: f.rendererHeaders })).status, 403)
  assert.equal((await fetch(f.origin + "/%2fsecret.js", { headers: f.rendererHeaders })).status, 400)
  const stream = await f.events()
  await f.ack(await stream.next())
  const bad = await fetch(f.origin + "/workspace-control/navigation", { method: "POST",
    headers: { ...f.auth, "Content-Type": "application/json" }, body: '{"visible":"false"}' })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.source, "workspace_frontend")
  assert.equal(f.calls.length, 0)
  stream.abort.abort()
})

test("header capability, exact presentation identity, authoritative title and revision events", async t => {
  let catalog = [{ id: "other", title: "Other" }, { id: "vendor-a", title: "Authoritative" }]
  const f = await fixture(t, 1000, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { request: { method: "bootstrap" } })
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.origin, new URL("http://" + req.headers.host).origin)
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ value: { conversations: catalog, selectedId: "other" }, error: null }))
  })
  const titleUrl = f.origin + "/workspace-control/title"
  const eventsUrl = f.origin + "/workspace-control/header-events"
  const headerUrl = f.origin + "/workspace-control/header?cap=" + f.cap
  const get = () => fetch(titleUrl, { headers: f.auth })
  const post = (value, headers = f.rendererHeaders, url = headerUrl) => fetch(url, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(value),
  })
  const draft = { conversationId: null, title: "New conversation", navigationWidth: 280, view: "home" }
  assert.equal((await get()).status, 503)
  assert.equal((await fetch(titleUrl, { headers: f.rendererHeaders })).status, 403)
  assert.equal((await fetch(eventsUrl, { headers: f.rendererHeaders })).status, 403)
  assert.equal((await post(draft, f.auth)).status, 403)
  assert.equal((await post(draft, { Cookie: f.cookie })).status, 403)
  assert.equal((await post({ ...draft, navigationWidth: -1 })).status, 400)
  assert.equal((await post({ ...draft, extra: true })).status, 400)
  assert.equal((await post(draft, f.rendererHeaders, headerUrl + "&extra=1")).status, 400)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = await fetch(eventsUrl, { headers: f.auth, signal: abort.signal })
  assert.equal(stream.status, 200)
  const reader = stream.body.getReader()
  let buffer = ""
  async function next() {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      buffer += Buffer.from(chunk.value).toString()
    }
    const end = buffer.indexOf("\n\n")
    const event = JSON.parse(buffer.slice(6, end))
    buffer = buffer.slice(end + 2)
    return event
  }
  assert.deepEqual(await next(), { revision: 0 })
  assert.deepEqual(await (await post(draft)).json(), { revision: 1 })
  assert.deepEqual(await next(), { revision: 1 })
  assert.deepEqual(await (await get()).json(), { revision: 1, ...draft })
  assert.equal(f.calls.length, 0)
  assert.deepEqual(await (await post(draft)).json(), { revision: 1 })
  const conversation = { ...draft, conversationId: "vendor-a", title: "Untrusted signal" }
  assert.deepEqual(await (await post(conversation)).json(), { revision: 2 })
  assert.deepEqual(await next(), { revision: 2 })
  assert.deepEqual(await (await get()).json(), { revision: 2, ...conversation, title: "Authoritative" })
  catalog = [{ id: "vendor-a", title: "Renamed" }]
  assert.deepEqual(await (await post({ ...conversation, title: "Renamed" })).json(), { revision: 3 })
  assert.deepEqual(await next(), { revision: 3 })
  assert.deepEqual(await (await get()).json(), { revision: 3, ...conversation, title: "Renamed" })
  catalog = []
  assert.equal((await get()).status, 502)
  const mcp = { ...draft, title: "MCP", view: "mcp" }
  assert.deepEqual(await (await post(mcp)).json(), { revision: 4 })
  assert.deepEqual(await next(), { revision: 4 })
  assert.deepEqual(await (await get()).json(), { revision: 4, ...mcp })
  assert.equal(f.calls.length, 3)
  abort.abort()
})

test("late title response cannot roll back a newer displayed conversation or rename", async t => {
  let received, release
  const requestStarted = new Promise(done => { received = done })
  const requestReleased = new Promise(done => { release = done })
  const f = await fixture(t, 1000, async (req, res) => {
    for await (const chunk of req) assert.ok(chunk)
    received()
    await requestReleased
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ value: { conversations: [{ id: "a", title: "Old title" }] }, error: null }))
  })
  t.after(release)
  const headerUrl = f.origin + "/workspace-control/header?cap=" + f.cap
  const post = value => fetch(headerUrl, { method: "POST",
    headers: { ...f.rendererHeaders, "Content-Type": "application/json" }, body: JSON.stringify(value) })
  const a = { conversationId: "a", title: "Old title", navigationWidth: 280, view: "home" }
  const get = () => fetch(f.origin + "/workspace-control/title", { headers: f.auth })
  assert.equal((await post(a)).status, 200)
  const stale = get()
  await requestStarted
  assert.deepEqual(await (await post({ ...a, title: "New title" })).json(), { revision: 2 })
  release()
  assert.equal((await stale).status, 409)
  const draft = { ...a, conversationId: null, title: "Draft" }
  assert.deepEqual(await (await post(draft)).json(), { revision: 3 })
  assert.deepEqual(await (await get()).json(), { revision: 3, ...draft })
})

function allocate(f, value, headers = f.auth) {
  return fetch(f.origin + "/v1/surfaces", { method: "POST",
    headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(value) })
}
function remove(f, id, headers = f.auth) {
  return fetch(f.origin + "/v1/surfaces/" + id, { method: "DELETE", headers })
}
async function openChild(f, conversationId) {
  const response = await allocate(f, { conversationId })
  assert.equal(response.status, 201)
  const descriptor = await response.json()
  assert.deepEqual(Object.keys(descriptor).sort(), ["pid", "surfaceId", "url"])
  assert.ok(Number.isSafeInteger(descriptor.pid) && descriptor.pid > 0 && descriptor.pid !== process.pid)
  const url = new URL(descriptor.url)
  assert.equal(url.searchParams.get("hh_chat_surface"), descriptor.surfaceId)
  assert.match(url.searchParams.get("cap"), /^[a-f0-9]{64}$/)
  assert.equal(url.pathname, "/index.html")
  assert.notEqual(url.origin, f.origin)
  const page = await fetch(descriptor.url)
  assert.equal(page.status, 200)
  const cookie = page.headers.get("set-cookie").split(";")[0]
  await page.text()
  return { ...descriptor, origin: url.origin, cookie }
}

test("surface allocation authenticates exact input and isolates real child processes", { timeout: 30000 }, async t => {
  const f = await fixture(t)
  assert.equal((await allocate(f, { conversationId: "c1" }, {})).status, 403)
  assert.equal((await allocate(f, { conversationId: "c1" }, f.rendererHeaders)).status, 403)
  assert.equal((await allocate(f, { conversationId: "c1" }, { ...f.auth, Origin: f.origin })).status, 403)
  for (const bad of [{}, { conversationId: "" }, { conversationId: " " }, { conversationId: 1 },
    { conversationId: "c1", extra: true }, ["c1"]]) {
    assert.equal((await allocate(f, bad)).status, 400)
  }
  const a = await openChild(f, "conversation-a")
  const b = await openChild(f, "conversation-b")
  const contextUrl = new URL("/surface-context", a.url)
  contextUrl.searchParams.set("cap", new URL(a.url).searchParams.get("cap"))
  assert.equal((await fetch(contextUrl)).status,403)
  assert.equal((await fetch(contextUrl,{headers:{Cookie:b.cookie}})).status,403)
  assert.deepEqual(await (await fetch(contextUrl,{headers:{Cookie:a.cookie}})).json(),{
    surfaceId:a.surfaceId,slotId:a.surfaceId,conversationId:"conversation-a",kind:"vendor",
  })
  contextUrl.searchParams.set("conversationId","conversation-b")
  assert.equal((await fetch(contextUrl,{headers:{Cookie:a.cookie}})).status,403)
  assert.notEqual(a.pid, b.pid)
  assert.notEqual(a.origin, b.origin)
  assert.notEqual(a.cookie, b.cookie)
  assert.equal((await fetch(a.origin + "/app.js", { headers: { Cookie: f.cookie } })).status, 403)
  assert.equal((await fetch(a.origin + "/app.js", { headers: { Cookie: b.cookie } })).status, 403)
  assert.equal((await fetch(a.origin + "/app.js", { headers: { Cookie: a.cookie } })).status, 200)
  const wrong = new URL(a.url)
  wrong.searchParams.set("hh_chat_surface", b.surfaceId)
  assert.equal((await fetch(wrong, { headers: { Cookie: a.cookie } })).status, 403)
  for (const path of ["/navigation.html", "/chat-container.html"]) {
    const wrongDocument = new URL(a.url)
    wrongDocument.pathname = path
    assert.equal((await fetch(wrongDocument, { headers: { Cookie: a.cookie } })).status, 404)
    wrongDocument.search = new URL(f.url).search
    assert.equal((await fetch(wrongDocument, { headers: { Cookie: a.cookie } })).status, 404)
  }
  assert.equal((await allocate({ ...a, auth: f.auth }, { conversationId: "nested" })).status, 404)
  assert.equal((await fetch(a.origin + "/workspace-control/navigation", { headers: f.auth })).status, 404)
  const proxyResponse = await fetch(a.origin + "/api", { method: "POST",
    headers: { Cookie: a.cookie, Origin: a.origin, "Content-Type": "application/json" }, body: "{}" })
  assert.equal(await proxyResponse.text(), "{}")
  assert.equal(f.calls[0].url, "/chat/api")
  assert.equal((await remove(f, a.surfaceId, {})).status, 403)
  const deleted = await remove(f, a.surfaceId)
  assert.equal(deleted.status, 204, await deleted.text())
  assert.equal((await remove(f, a.surfaceId)).status, 404)
  assert.throws(() => process.kill(a.pid, 0), { code: "ESRCH" })
  await assert.rejects(fetch(a.url))
  assert.equal((await fetch(b.url)).status, 200)
  await f.close()
  assert.throws(() => process.kill(b.pid, 0), { code: "ESRCH" })
})

test("vendor surface grants are independent from Desktop and other vendor pages", { timeout: 30000 }, async t => {
  const codex="b".repeat(64),antigravity="c".repeat(64)
  const f=await fixture(t,1000,undefined,{"codex-gateway":codex,antigravity})
  const headers=(grant,pageId)=>({Authorization:"Bearer "+grant,...(pageId?{"X-HH-Extension-Page":pageId}:{})})
  assert.equal((await allocate(f,{conversationId:"vendor-c"},headers(codex))).status,400)
  const response=await allocate(f,{conversationId:"vendor-c"},headers(codex,"page-a"))
  assert.equal(response.status,201)
  const child=await response.json()
  const read=()=>fetch(f.origin+"/v1/surfaces/"+child.surfaceId,{headers:f.auth})
  assert.deepEqual(await(await read()).json(),{...child,owner:"codex-gateway",pageId:"page-a",conversationId:"vendor-c"})
  assert.equal((await fetch(f.origin+"/workspace-control/title",{headers:headers(codex,"page-a")})).status,403)
  assert.equal((await fetch(f.origin+"/v1/surfaces/"+child.surfaceId,{headers:headers(codex,"page-a")})).status,403)
  assert.equal((await remove(f,child.surfaceId,headers(antigravity,"page-a"))).status,404)
  assert.equal((await remove(f,child.surfaceId,headers(codex,"page-b"))).status,404)
  assert.equal((await remove(f,child.surfaceId,f.auth)).status,404)
  assert.equal((await fetch(child.url)).status,200)
  assert.equal((await remove(f,child.surfaceId,headers(codex,"page-a"))).status,204)
  assert.equal((await read()).status,404)
  assert.throws(()=>process.kill(child.pid,0),{code:"ESRCH"})
})

test("abrupt parent process death closes child pipe and child HTTP stream", { timeout: 30000 }, async t => {
  const f = await fixture(t)
  const parent = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url)),
    "--workspace-url", f.workspaceUrl, "--assets", f.assets, "--control-token", token],
  { stdio: ["ignore", "pipe", "inherit"], windowsHide: true })
  const exit = once(parent, "exit")
  t.after(async () => { if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL"); await exit })
  const lines = createInterface({ input: parent.stdout })
  const [line] = await once(lines, "line")
  const descriptor = JSON.parse(line)
  assert.deepEqual(Object.keys(descriptor).sort(), ["navigationUrl", "origin", "url"])
  const chat = new URL(descriptor.url)
  const nav = new URL(descriptor.navigationUrl)
  assert.equal(chat.pathname, "/chat-container.html")
  assert.equal(nav.pathname, "/navigation.html")
  assert.equal(chat.origin, descriptor.origin)
  assert.equal(nav.origin, descriptor.origin)
  assert.equal(chat.search, nav.search)
  const child = await openChild({ ...descriptor, auth: f.auth }, "parent-death")
  const response = await fetch(child.origin + "/events", { headers: { Cookie: child.cookie } })
  const reader = response.body.getReader()
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: first\n\n")
  parent.kill("SIGKILL")
  await exit
  try {
    assert.equal((await reader.read()).done, true)
  } catch (cause) {
    assert.ok(cause instanceof TypeError)
  }
  await assert.rejects(fetch(child.url))
})

test("supervised parent EOF joins all child processes before exit", { timeout: 30000 }, async t => {
  const f = await fixture(t)
  const parent = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url)),
    "--workspace-url", f.workspaceUrl, "--assets", f.assets, "--control-token", token, "--supervised"],
  { stdio: ["pipe", "pipe", "inherit"], windowsHide: true })
  const exit = once(parent, "exit")
  t.after(async () => { if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL"); await exit })
  const lines = createInterface({ input: parent.stdout })
  const [line] = await once(lines, "line")
  const descriptor = JSON.parse(line)
  const owner = { ...descriptor, auth: f.auth }
  const a = await openChild(owner, "supervised-a")
  const b = await openChild(owner, "supervised-b")
  parent.stdin.end()
  assert.deepEqual(await exit, [0, null])
  assert.throws(() => process.kill(a.pid, 0), { code: "ESRCH" })
  assert.throws(() => process.kill(b.pid, 0), { code: "ESRCH" })
  await assert.rejects(fetch(a.url))
  await assert.rejects(fetch(b.url))
})

test("externally terminated child cannot be reopened or retained as a live surface", { timeout: 30000 }, async t => {
  const f = await fixture(t)
  const child = await openChild(f, "external-death")
  const response = await fetch(child.origin + "/events", { headers: { Cookie: child.cookie } })
  const reader = response.body.getReader()
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: first\n\n")
  process.kill(child.pid, "SIGKILL")
  await reader.read().then(value => assert.equal(value.done, true), cause => assert.ok(cause instanceof TypeError))
  // The socket and process exit notifications are independent. If the owner has
  // not consumed exit yet, DELETE joins the same process before acknowledging.
  const result = await remove(f, child.surfaceId)
  assert.ok([204, 404].includes(result.status), await result.text())
  assert.equal((await remove(f, child.surfaceId)).status, 404)
  await assert.rejects(fetch(child.url))
})
