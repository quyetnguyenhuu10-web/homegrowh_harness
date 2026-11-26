import assert from "node:assert/strict"
import { test } from "node:test"
import { randomBytes } from "node:crypto"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { createRequire } from "node:module"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"
import { startIndependentBackendFixture } from "../scripts/independent-backend-fixture.mjs"
import { splitConversationStorage } from "../../../scripts/migrations/split_conversations.mjs"
import { startWorkspaceFrontend } from "../../../workspace-frontend/server.mjs"
import { readHistoryPageSse } from "../../../package/desktop_protocol/src/page_stream.public.ts"

async function verifyActualRenderer(root, temp, fixture) {
  const listener = createServer()
  await new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(0, "127.0.0.1", resolve) })
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  const desktop = join(root, "host/desktop")
  const electron = createRequire(join(desktop, "package.json"))("electron")
  const env = { ...process.env, HH_WORKSPACE_FRONTEND_NODE: process.execPath }
  for (const key of ["ELECTRON_RUN_AS_NODE","HH_CHAT_HOST_GRANT","HH_ROOT_API_TOKEN","HH_HOST_RUNTIME_URL","HH_HOST_RUNTIME_TOKEN","HH_WORKSPACE_FRONTEND_URL","HH_WORKSPACE_FRONTEND_CONTROL_TOKEN"]) delete env[key]
  const child = spawn(installedExecutable("job_owner.exe"), ["--", electron, desktop, ...(process.env.HH_PAGE_PROBE_VISIBLE === "1" ? [] : ["--hidden"]),
    "--workspace-frontend", "--profile", join(temp, "profile"), "--chat-model-url", fixture.chatModelUrl,
    "--remote-debugging-port=" + port], { cwd: desktop, env, windowsHide: true, stdio: ["ignore","pipe","pipe"] })
  let socket, stderr = "", seq = 0
  child.stderr.on("data", bytes => { stderr = (stderr + String(bytes)).slice(-4000) })
  child.stdout.resume()
  const exited = new Promise(resolve => child.once("exit", resolve))
  const network = new Map()
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, check, label, ms = 15000) => {
    const end = Date.now() + ms
    let last
    while (Date.now() < end) {
      if (child.exitCode !== null) throw Error("Electron exited: " + stderr)
      try { last = await read(); if (check(last)) return last } catch (cause) { last = String(cause) }
      await delay(100)
    }
    throw Error(label + ": " + JSON.stringify(last) + " " + JSON.stringify([...network.values()]) + " " + stderr)
  }
  try {
    const target = await until(async () => (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json())
      .find(row => new URL(row.url).pathname === "/chat-container.html"), Boolean, "ChatContainer target")
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
    socket.addEventListener("message", event => {
      const packet = JSON.parse(event.data), p = packet.params
      if (packet.method === "Network.requestWillBeSent" && p.request.method === "POST") {
        try {
          const command = JSON.parse(p.request.postData).request
          if (command.method === "page" || command.method === "resync")
            network.set(p.requestId, { method: command.method, page: command.page, sent: true })
        } catch {}
      }
      const row = network.get(p?.requestId)
      if (row && packet.method === "Network.responseReceived") row.status = p.response.status
      if (row && packet.method === "Network.loadingFinished") row.finished = true
      if (row && packet.method === "Network.loadingFailed") row.failure = p.errorText
    })
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      const onMessage = event => {
        const packet = JSON.parse(event.data)
        if (packet.id !== id) return
        clearTimeout(timer); socket.removeEventListener("message", onMessage)
        if (packet.error || packet.result?.exceptionDetails) reject(Error(method + " failed"))
        else resolve(packet.result)
      }
      const timer = setTimeout(() => { socket.removeEventListener("message", onMessage); reject(Error(method + " timeout")) }, 5000)
      socket.addEventListener("message", onMessage)
      socket.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => (await rpc("Runtime.evaluate", { expression, returnByValue: true })).result.value
    await rpc("Network.enable")
    // A hidden native view cannot receive CDP compositor mouse input on
    // Windows. Exercise the real DOM wheel listener, not the request buffer.
    await rpc("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
    const state = () => evaluate(`(()=>{
      const node=document.querySelector(".chat-transcript:not(.chat-transcript--staged)"), region=document.querySelector(".chat-transcript-region");
      const staged=document.querySelector(".chat-transcript--staged");
      return {ready:document.documentElement.dataset.desktopReady==="true",phase:region?.dataset.pagePhase,
        id:region?.dataset.pageRequestId,rows:node?.querySelectorAll(".transcript-inner > .transcript-row").length,
        first:node?.querySelector(".transcript-inner > .transcript-row")?.dataset.rowId,
        last:node?.querySelector(".transcript-inner > .transcript-row:last-child")?.dataset.rowId,
        staged:!!staged,visibility:document.visibilityState,frames:window.__pageProbeFrames ?? 0,
        heights:[node?.clientHeight,staged?.clientHeight],widths:[node?.clientWidth,staged?.clientWidth],stagedTop:staged?.scrollTop,
        skeleton:!!document.querySelector(".chat-page-transaction__skeleton"),top:node?.scrollTop,max:node?node.scrollHeight-node.clientHeight:0}
    })()`)
    await until(state, s => s.ready && s.rows === 120 && s.max > 0, "Initial history")
    // CDP can report net::ERR_ABORTED after a Response stream has already
    // delivered EOF to JS. Record the actual consumer receipt, not a
    // compositor/devtools event, without cloning or changing the response.
    await evaluate(`(()=>{
      const fetch=window.fetch.bind(window);
      window.__pageBodyReceipts=Object.create(null);
      window.fetch=async(input,options)=>{
        const response=await fetch(input,options);
        let command;try{command=JSON.parse(options?.body).request}catch{}
        if(command?.method==="page"){
          const receipt=window.__pageBodyReceipts[command.page.requestId]={status:response.status,bytes:0,eof:false};
          const body=response.body;
          const getReader=body.getReader.bind(body);
          body.getReader=(...args)=>{
            const reader=getReader(...args),read=reader.read.bind(reader);
            reader.read=async(...args)=>{
              try{const next=await read(...args);receipt.eof=next.done;if(next.value)receipt.bytes+=next.value.byteLength;return next}
              catch(error){receipt.error=String(error);throw error}
            };
            return reader;
          };
        }
        return response;
      };
      return true;
    })()`)
    // Deterministically deliver an old, at-tail snapshot AFTER a page
    // has left the live tail. Real focus/reconnect can cause this order.
    const holdResync = () => evaluate(`(()=>{
      const fetch=window.fetch.bind(window);
      window.__pageResyncProbe={captured:false,released:false};
      window.fetch=async (input,options)=>{
        const response=await fetch(input,options);
        let command;try{command=JSON.parse(options?.body).request}catch{}
        if(command?.method!=="resync"||window.__pageResyncProbe.captured)return response;
        window.__pageResyncProbe.captured=true;
        await new Promise(resolve=>window.__releasePageResync=resolve);
        window.__pageResyncProbe.released=true;
        return response;
      };
      window.dispatchEvent(new Event("focus"));return true;
    })()`)
    await evaluate(`(()=>{window.__pageProbeFrames=0;let i=0;const tick=()=>{window.__pageProbeFrames=++i;if(i<600)requestAnimationFrame(tick)};requestAnimationFrame(tick);return true})()`)
    for (const [requestId, direction] of [[1,"older"],[2,"older"],[3,"older"],[4,"newer"],[5,"newer"]]) {
      if (requestId === 2) {
        await holdResync()
        await until(() => evaluate("window.__pageResyncProbe.captured"), Boolean, "Capture pre-page resync")
      }
      await evaluate(`(()=>{const node=document.querySelector(".chat-transcript:not(.chat-transcript--staged)"); node.dispatchEvent(new WheelEvent("wheel",{deltaY:${direction==="older"?-100000:100000},bubbles:true,cancelable:true}));return true})()`)
      const settled = await until(state, s => s.phase === "committed" && Number(s.id) === requestId && !s.staged && !s.skeleton,
        "Renderer page " + requestId + " " + direction, 7000)
      const first = [241,121,1,121,241][requestId - 1]
      assert.equal(settled.rows, 240, "Page must retain the full bounded viewport")
      assert.equal(settled.first, "fixture-send-" + first)
      assert.equal(settled.last, "fixture-send-" + (first + 239))
      // Require the actual stream reader's EOF plus the independently
      // observed HTTP status and exact committed window. DevTools'
      // loadingFinished is diagnostic, not the page protocol receipt.
      await until(() => Promise.resolve([...network.values()].find(row => row.page?.requestId === requestId)),
        row => row?.status === 200, "Network page " + requestId, 5000)
      const bodyReceipt = await evaluate(`window.__pageBodyReceipts[${requestId}]`)
      assert.equal(bodyReceipt?.status, 200)
      assert.equal(bodyReceipt?.eof, true, JSON.stringify(bodyReceipt))
      assert.ok(bodyReceipt.bytes > 0 && !bodyReceipt.error, JSON.stringify(bodyReceipt))
      console.log("PAGE-PROBE DOM commit", requestId, direction, JSON.stringify(settled))
      if (requestId === 2) {
        await evaluate("window.__releasePageResync();true")
        // Wait for response consumption and React commit, without forcing
        // the production owner to adopt a timing dependency.
        await delay(1600)
        const after = await state()
        assert.equal(after.first, settled.first, "Stale resync rolled back first page row")
        assert.equal(after.last, settled.last, "Stale resync rolled back last page row")
        assert.equal(after.rows, 240, "Stale resync replaced paged window")
      }
    }
  } finally {
    socket?.close()
    if (child.exitCode === null) { child.kill(); await exited }
  }
}

test("Split ChatContainer HTTP proxy returns correlated pages from actual Rust history", { timeout: 60000 }, async () => {
  const root = resolve(import.meta.dirname, "../../..")
  const temp = await mkdtemp(join(tmpdir(), "hh-page-transport-"))
  let fixture, frontend
  try {
    const repository = join(temp, "repo"), databaseRoot = join(temp, "data"), workspaceRoot = join(temp, "workspace")
    await mkdir(repository)
    await splitConversationStorage({ legacyRoot: join(temp, "empty"), conversationRoot: databaseRoot, workspaceRoot, apply: true })
    fixture = await startIndependentBackendFixture({ root, repository, databaseRoot, workspaceRoot })
    frontend = await startWorkspaceFrontend({ workspaceUrl: new URL(fixture.chatModelUrl).origin + "/chat/",
      assets: resolve(root, "workspace-frontend/dist"), controlToken: randomBytes(32).toString("hex") })
    const document = await fetch(frontend.url)
    assert.equal(document.status, 200)
    const cookie = document.headers.get("set-cookie").split(";")[0]
    await document.arrayBuffer()
    const request = async command => {
      console.log("PAGE-PROBE dispatch", command.method, command.page?.requestId ?? "")
      const response = await fetch(new URL("/api", frontend.origin), {
        method: "POST", headers: { "Content-Type": "application/json", Origin: frontend.origin,
          Cookie: cookie, Accept: command.method === "page" ? "text/event-stream, application/json" : "application/json" },
        body: JSON.stringify({ request: command }), signal: AbortSignal.timeout(20000),
      })
      console.log("PAGE-PROBE response", command.method, command.page?.requestId ?? "", response.status, response.headers.get("content-type"))
      const text = command.method === "page" ? await readHistoryPageSse(response) : await response.text()
      const packet = JSON.parse(text)
      assert.equal(packet.error, null, JSON.stringify(packet.error))
      if (command.method === "page") console.log("PAGE-PROBE decoded", JSON.stringify(packet.value.response))
      return packet.value
    }
    const created = await request({ method: "create", repositoryPath: repository })
    const conversationId = created.id, viewId = "paging-fixture-view"
    await request({ method: "open", conversationId, viewId })
    await request({ method: "release_view", conversationId, viewId })
    // Seed ONLY the isolated fixture's durable event store, using the same
    // user-message envelope as Root's display_history integration tests.
    const catalog = new DatabaseSync(join(databaseRoot, "catalog.sqlite"), { readOnly: true })
    const row = catalog.prepare("SELECT database_file FROM conversations WHERE id=?").get(conversationId)
    catalog.close()
    assert.ok(row?.database_file)
    const db = new DatabaseSync(join(databaseRoot, conversationId, row.database_file))
    try {
      const insert = db.prepare("INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json) VALUES(?,'event','1',?,'host_desktop',2,'user_message',?,?)")
      db.exec("BEGIN")
      for (let i = 1; i <= 480; i++) {
        const id = "fixture-send-" + i
        insert.run(i, String(i), JSON.stringify([{ type: "desktop_run_id", value: id }, { type: "stream_id", value: id }]),
          JSON.stringify({ input_id: id, content: "Historical message " + i + " " + "Text ".repeat(100) }))
      }
      db.exec("COMMIT")
    } finally { db.close() }
    await request({ method: "open", conversationId, viewId })
    for (const [requestId, direction] of [[1,"older"],[2,"older"],[3,"older"],[4,"newer"],[5,"newer"]]) {
      const page = await request({ method: "page", conversationId, viewId, page: { type: "page", requestId, direction } })
      assert.equal(page.type, "batch")
      assert.equal(page.direction, direction)
      assert.equal(page.response.requestId, requestId)
      assert.ok(page.mutations.length > 0, "Fixture must actually read a page")
    }
    await request({ method:"release_view", conversationId, viewId })
    await frontend.close(); frontend = undefined
    await verifyActualRenderer(root, temp, fixture)
  } finally {
    await frontend?.close()
    await fixture?.close()
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
