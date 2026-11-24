// Physical BACKEND-001 launcher check. Supply freshly built standalone artifacts:
// HH_ROOT_EXECUTABLE, HH_CHAT_EXECUTABLE and HH_NATIVE_EXECUTABLE.
// Run: node --test scripts/verification/backend-standalone-launcher.test.mjs
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve, extname } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { createHostEventFragmentDecoder } from "../../package/chat-workspace/src/ui/event_fragments.ts"
import { readHistoryPageSse } from "../../package/chat-workspace/src/ui/page_stream.ts"

const scripts = fileURLToPath(new URL("../", import.meta.url))
// Public protocol bundle is copied into each installation; never referenced
// from the running business processes or the empty working repository.
const protocolBundle = resolve(process.env.HH_BACKEND_PROTOCOL_FIXTURE ?? join(scripts, "../backend/rust/root-backend/configs"))
const hash = async file => createHash("sha256").update(await readFile(file)).digest("hex")
const q = JSON.stringify
async function freePort() {
  const s = createServer()
  await new Promise((ok, fail) => {
    s.once("error", fail)
    s.listen(0, "127.0.0.1", ok)
  })
  const port = s.address().port
  await new Promise((ok, fail) => s.close(error => error ? fail(error) : ok()))
  return port
}
async function artifact(env, destination) {
  assert.ok(process.env[env], `Set ${env} to the physical artifact`)
  const original = resolve(process.env[env])
  const before = await hash(original)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(original, destination)
  assert.equal(await hash(destination), before)
  return { original, destination, before }
}
async function commonConfig(dir, native) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "runtimev2.toml"), `version=2\n[runtime]\ntool_result_timeout_ms=15000\n[runtime.tool_runtime_executable]\npath=${q(native)}\narguments=['--','tool_runtime']\n[runtime.session_runtime_executable]\npath=${q(native)}\narguments=['--','session_runtime_v2']\n[runtime.tool_definitions]\npath='tools.json'\n[permissions]\nnetwork_access=['none']\n`)
  await writeFile(join(dir, "tools.json"), "[]")
  await copyFile(join(protocolBundle, "model_protocol.json"), join(dir, "model_protocol.json"))
  await copyFile(join(protocolBundle, "tool_results.json"), join(dir, "tool_results.json"))
  await cp(join(protocolBundle, "protocol"), join(dir, "protocol"), { recursive: true })
}

// Actual ready and process exit events; no process/HTTP readiness polling.
function startOwner(executable, args, cwd, env, readyType) {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })
  child.stdin.on("error", () => {})
  const exit = new Promise(resolve => {
    child.once("error", error => resolve({ error: error.message }))
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`Missing ${readyType}: ${stderr}`)), 30000)
    lines.on("line", line => {
      console.log(line)
      let frame
      try { frame = JSON.parse(line) } catch { return }
      if (frame.type === readyType) {
        clearTimeout(timer)
        resolve(frame.url)
      }
    })
    void exit.then(result => {
      clearTimeout(timer)
      reject(Error(`Exited before ${readyType}: ${q(result)} ${stderr}`))
    })
  })
  // A failed startup may be handled by the caller after the exit receipt.
  void ready.catch(() => {})
  return {
    child, ready, exit,
    get diagnostic() { return stderr },
    async close() {
      child.stdin.end()
      let timer
      const result = await Promise.race([exit, new Promise(resolve => {
        timer = setTimeout(() => resolve(null), 15000)
      })])
      clearTimeout(timer)
      if (!result) {
        child.kill()
        await exit
        throw Error(`Owned process failed graceful shutdown: ${stderr}`)
      }
      console.log(`EXIT pid=${child.pid} ${q(result)}`)
      assert.equal(result.code, 0, stderr)
    }
  }
}

async function request(origin, path, body, token, quiet = false) {
  const response = await fetch(new URL(path, origin), {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : q(body),
    signal: AbortSignal.timeout(15000), redirect: "error",
  })
  const packet = await response.json()
  console.log(`HTTP ${response.status} ${path} ${quiet ? "(bounded snapshot checked below)" : q(packet)}`)
  return { status: response.status, packet }
}
function success(result) {
  assert.equal(result.status, 200)
  assert.equal(result.packet.error, null, q(result.packet))
  return result.packet.value
}

// HISTORY-001 fixture: only test-owned SQLite in the temporary installation.
// More raw events than render rows, gaps in row_position and decreasing
// timestamps; expected render identity/order is frozen before opening.
async function normalizedHistoryFixture({ base, rootUrl, chatUrl, token, conversationId }) {
  const total = 370, count = 120
  const ids = Array.from({ length: total }, (_, index) => `fixture-user-${index+1}`)
  const large = "Tiếng Việt🙂".repeat(32000)
  const contents = ids.map((id,index) => index === total-1 ? large : `Message ${id}`)
  const storage = join(base, "direct-root-storage", conversationId, "conversation.db")
  // The preceding empty read created this database under the real Root owner.
  const db = new DatabaseSync(storage)
  try {
    const insert = db.prepare("INSERT INTO events(row_position,kind,sequence,timestamp_ms,source,level,type,references_json,data_json) VALUES(?,?,?,?,?,?,?,?,?)")
    db.exec("BEGIN IMMEDIATE")
    for (let i=0;i<total;i++) {
      const run = ids[i]
      insert.run(4*i+1,"event",String(2*i+1),String(100000-i),"host_desktop",2,"user_message",
        q([{type:"desktop_run_id",value:run}]),q({input_id:run,content:contents[i]}))
      insert.run(4*i+3,"event",String(2*i+2),String(100000-i),"fixture",2,"history_fixture_hidden","[]","{}")
    }
    db.exec("COMMIT")
  } finally { db.close() }

  const rootRange = async body => {
    const response = await fetch(new URL("/v1/conversation/history/rows",rootUrl),{
      method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},
      body:q({conversationId,...body}),signal:AbortSignal.timeout(60000)})
    assert.equal(response.status,200)
    assert.match(response.headers.get("content-type"), /text\/event-stream/)
    const frames=(await response.text()).split("\n\n").filter(Boolean)
      .map(frame=>JSON.parse(frame.replace(/^data: /,"")))
    const begin=frames.shift(),end=frames.pop()
    assert.equal(begin.kind,"history_begin")
    assert.equal(end.kind,"history_end")
    const records=[]; let parts=[],length=0
    for(const f of frames){
      assert.equal(f.kind,"history_chunk")
      assert.equal(f.conversationId,conversationId)
      assert.equal(f.snapshotPosition,begin.snapshotPosition)
      assert.equal(f.snapshotRevision,begin.snapshotRevision)
      assert.equal(f.offset,length)
      const chunk=Buffer.from(f.bytesBase64,"base64")
      assert.ok(chunk.length<=48*1024)
      parts.push(chunk); length+=chunk.length
      if(length===f.totalBytes){
        const record=JSON.parse(Buffer.concat(parts,length).toString("utf8"))
        assert.equal(record.ordinal,f.rowPosition)
        assert.equal(record.rowId,record.row.id)
        records.push(record); parts=[];length=0
      }
    }
    assert.equal(length,0); assert.equal(records.length,end.rowCount)
    assert.equal(begin.firstRowId,records[0]?.rowId??null)
    assert.equal(begin.lastRowId,records.at(-1)?.rowId??null)
    return {begin,end,records,frames:frames.length}
  }
  const rootLatest=await rootRange({selector:"latest",rowCount:count})
  assert.deepEqual(rootLatest.records.map(r=>r.rowId),ids.slice(-count))
  assert.equal(rootLatest.records.at(-1).row.content,large)
  assert.ok(rootLatest.frames>count)
  const pin={snapshotPosition:rootLatest.begin.snapshotPosition,snapshotRevision:rootLatest.begin.snapshotRevision}
  const rootBefore=await rootRange({selector:"before",startRow:ids[total-count],rowCount:count,...pin})
  assert.deepEqual(rootBefore.records.map(r=>r.rowId),ids.slice(total-2*count,total-count))
  const rootEarliest=await rootRange({selector:"earliest",rowCount:count,...pin})
  assert.deepEqual(rootEarliest.records.map(r=>r.rowId),ids.slice(0,count))
  const rootStart=await rootRange({selector:"start",startRow:ids[19],rowCount:3,...pin})
  assert.deepEqual(rootStart.records.map(r=>r.rowId),ids.slice(19,22))
  const rootAfter=await rootRange({selector:"after",startRow:ids[19],rowCount:3,...pin})
  assert.deepEqual(rootAfter.records.map(r=>r.rowId),ids.slice(20,23))

  const viewId="normalized-history-view"
  const rpc=(request,quiet=false)=>requestHistory(request,quiet)
  const requestHistory=(command,quiet)=>request(chatUrl,"/v1/chat/requests",{request:command},undefined,quiet)
  const decoder=createHostEventFragmentDecoder()
  const abort=new AbortController()
  const eventResponse=await fetch(new URL("/chat/events",chatUrl),{signal:abort.signal})
  assert.equal(eventResponse.status,200)
  const reader=eventResponse.body.getReader()
  const utf8=new TextDecoder("utf-8",{fatal:true})
  const nextInitial=async()=>{
    let pending="",fragments=0
    for(;;){
      const next=await reader.read()
      if(next.done)throw Error("Initial history stream ended before receipt")
      pending+=utf8.decode(next.value,{stream:true})
      let boundary
      while((boundary=pending.indexOf("\n\n"))!==-1){
        const frame=pending.slice(0,boundary);pending=pending.slice(boundary+2)
        if(!frame.startsWith("data: "))continue
        const packet=JSON.parse(frame.slice(6))
        if(packet.type==="hh_event_fragment")fragments++
        const event=decoder.push(packet)
        if(event?.type==="render"&&event.viewId===viewId&&event.change.response?.requestId===0){
          assert.equal(event.conversationId,conversationId)
          assert.ok(fragments>1,"Large initial render must be fragmented")
          const rows=event.change.mutations.find(m=>m.type==="append").items
          assert.deepEqual(rows.map(r=>r.id),ids.slice(-count))
          assert.equal(rows.at(-1).content,large)
          return
        }
      }
    }
  }
  const initial=nextInitial()
  void initial.catch(()=>{})
  let deadline
  try {
    deadline=setTimeout(()=>abort.abort(Error("Initial render receipt deadline")),60000)
    success(await rpc({method:"open",conversationId,viewId}))
    await initial
  } finally {clearTimeout(deadline);abort.abort();await reader.cancel().catch(()=>{})}
  const state=async()=>success(await rpc({method:"resync",conversationId,viewId},true))
  // Detached resync intentionally returns no rows in the original contract.
  // Reconstruct the renderer window from the actual page mutation receipts.
  let mounted=(await state()).rows
  let receipt={hasOlder:true,hasNewer:false}
  const assertWindow=async(start,end,older,newer)=>{
    const snapshot=await state()
    assert.deepEqual(mounted.map(r=>r.id),ids.slice(start,end))
    assert.deepEqual(mounted.map(r=>r.content),contents.slice(start,end))
    assert.deepEqual(snapshot.rows,newer?[]:mounted)
    assert.equal(snapshot.hasOlder,older);assert.equal(snapshot.hasNewer,newer)
    assert.equal(receipt.hasOlder,older);assert.equal(receipt.hasNewer,newer)
    assert.ok(mounted.length<=240)
  }
  let requestId=0
  const page=async direction=>{
    const response=await fetch(new URL("/chat/api",chatUrl),{
      method:"POST",headers:{"Content-Type":"application/json",Accept:"text/event-stream, application/json"},
      body:q({request:{method:"page",conversationId,viewId,page:{type:"page",direction,requestId:++requestId}}}),
      signal:AbortSignal.timeout(60000)})
    assert.equal(response.status,200)
    assert.match(response.headers.get("content-type"),/text\/event-stream/)
    const result=JSON.parse(await readHistoryPageSse(response))
    assert.equal(result.error,null,q(result.error))
    assert.equal(result.value.response.requestId,requestId)
    assert.equal(result.value.direction,direction)
    for(const m of result.value.mutations){
      switch(m.type){
        case "clear":mounted=[];break
        case "append":mounted.push(...m.items);break
        case "prepend":mounted.unshift(...m.items);break
        case "trim_start":mounted.splice(0,m.count);break
        case "trim_end":mounted.splice(mounted.length-m.count,m.count);break
        case "update":{
          const i=mounted.findIndex(r=>r.id===m.id)
          assert.ok(i>=0,"Update must target a mounted row")
          mounted[i]=m.item;break
        }
        default:assert.fail(`Unexpected page mutation ${q(m)}`)
      }
    }
    receipt=result.value.response
  }
  await assertWindow(250,370,true,false)
  await page("older");await assertWindow(130,370,true,false)
  await page("older");await assertWindow(10,250,true,true)
  await page("older");await assertWindow(0,240,false,true)
  await page("newer");await assertWindow(120,360,true,true)
  await page("newer");await assertWindow(130,370,true,false)
  console.log("HISTORY-001 actual SQLite → Root normalized SSE → Chat → renderer SSE: 740 raw events, 370 render rows, latest 120, bounded 240, bidirectional, Unicode fragment exact")
}
async function lifecycle({ base, rootBinary, chatBinary, rootCwd, chatCwd, root, rootConfig, chatConfig, env, native }) {
  const token = randomBytes(32).toString("hex")
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const rootArgs = ["--installation", root, "--host", "127.0.0.1", "--port", String(port),
    "--supervised", "true", "--database-root", join(base, "direct-root-storage"),
    "--runtime-config", join(rootConfig, "runtimev2.toml"), "--protocol-registry", join(rootConfig, "model_protocol.json")]
  const rootEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("HH_")))
  rootEnv.HH_ROOT_API_TOKEN = token
  const chatEnv = { ...env, HH_ROOT_API_TOKEN: token, HH_CHAT_HTTP_PORT: "0",
    HH_CHAT_WORKSPACE_ROOT: join(base, "direct-chat-storage"), HH_CHAT_NATIVE_EXECUTABLE: native }
  let rootProcess, chatProcess, rootUrl, chatUrl
  const openRoot = async () => {
    rootProcess = startOwner(rootBinary, rootArgs, rootCwd, rootEnv, "root_control_ready")
    rootUrl = await rootProcess.ready
    assert.equal(rootUrl, origin)
    console.log(`ROOT pid=${rootProcess.child.pid} cwd=${rootCwd} url=${rootUrl}`)
  }
  const openChat = async () => {
    chatProcess = startOwner(chatBinary, ["--root-url", origin], chatCwd, chatEnv, "chat_control_ready")
    chatUrl = await chatProcess.ready
    assert.notEqual(new URL(chatUrl).port, String(port))
    console.log(`CHAT pid=${chatProcess.child.pid} cwd=${chatCwd} url=${chatUrl}`)
  }
  const chatRpc = method => request(chatUrl, "/v1/chat/requests", { request: { method } })
  try {
    await openRoot()
    const unauthenticated = await request(rootUrl, "/v1/conversations")
    assert.equal(unauthenticated.status, 401)
    assert.deepEqual(success(await request(rootUrl, "/v1/conversations", undefined, token)), [])
    const cid = "root-independent-fixture"
    assert.equal(success(await request(rootUrl, "/v1/conversations", { id: cid }, token)).id, cid)
    assert.deepEqual(success(await request(rootUrl, "/v1/conversation/history", { conversationId: cid }, token)), { events: [], fragments: [] })
    const sse = await fetch(new URL("/session-events", rootUrl), {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
    })
    assert.equal(sse.status, 200)
    assert.match(sse.headers.get("content-type"), /text\/event-stream/)
    await sse.body.cancel()
    console.log("Root-only authenticated catalog/create/history/SSE")
    await rootProcess.close()
    rootProcess = undefined
    // Chat is deliberately started while no Root owns its configured port.
    await openChat()
    const prefs = success(await chatRpc("get_ui_preferences"))
    assert.ok(prefs && typeof prefs === "object")
    const unavailable = await chatRpc("bootstrap")
    assert.equal(unavailable.packet.error.source, "chat")
    assert.equal(unavailable.packet.error.operation, "/v1/conversations")
    assert.equal(unavailable.packet.error.type, "system_error")
    assert.ok(unavailable.packet.error.data.some(value => value.kind === "ConnectionRefused"))
    assert.equal(unavailable.packet.value, null)
    // Start Root again without restarting Chat. Its local listener and state
    // must survive unavailable peer and successfully use the new peer.
    await openRoot()
    assert.ok(success(await request(rootUrl, "/v1/conversations", undefined, token)).some(row => row.id === cid))
    const bootstrap = success(await chatRpc("bootstrap"))
    assert.equal(bootstrap.models[0].model_id, "fixture-model")
    // The old bootstrap-only assertion did not exercise initial page loading.
    const repositoryPath = bootstrap.newChatRepositoryPath ?? bootstrap.repositoryPaths?.[0]
    assert.ok(repositoryPath, "Chat must retain its repository before the first Send")
    const conversation = success(await request(chatUrl, "/v1/chat/requests",
      { request: { method: "create", repositoryPath, intentId: "initial-history-fixture" } }))
    const viewId = "initial-history-view"
    const opened = success(await request(chatUrl, "/v1/chat/requests",
      { request: { method: "open", conversationId: conversation.id, viewId } }))
    assert.equal(opened.model_id, "fixture-model")
    const snapshot = success(await request(chatUrl, "/v1/chat/requests",
      { request: { method: "resync", conversationId: conversation.id, viewId } }))
    assert.equal(snapshot.conversationId, conversation.id)
    assert.equal(snapshot.viewId, viewId)
    assert.deepEqual(snapshot.rows, [])
    assert.equal(snapshot.hasOlder, false)
    assert.equal(snapshot.hasNewer, false)
    await normalizedHistoryFixture({base,rootUrl,chatUrl,token,conversationId:conversation.id})
    await rootProcess.close()
    rootProcess = undefined
    success(await chatRpc("get_ui_preferences"))
    await openRoot()
    assert.ok(success(await request(rootUrl, "/v1/conversations", undefined, token)).some(row => row.id === cid))
    await chatProcess.close()
    chatProcess = undefined
    success(await request(rootUrl, "/v1/conversations", undefined, token))
    await openChat()
    assert.equal(success(await chatRpc("bootstrap")).models[0].model_id, "fixture-model")
    await chatProcess.close()
    chatProcess = undefined
    await rootProcess.close()
    rootProcess = undefined
    console.log("Independent Root/Chat stop/restart, peer failure and reconnect")
  } finally {
    try {
      if (chatProcess) await chatProcess.close()
    } finally {
      if (rootProcess) await rootProcess.close()
    }
  }
}
async function expectRejected(executable, args, cwd, env, readyType, errorPattern) {
  const owner = startOwner(executable, args, cwd, env, readyType)
  try {
    const first = await Promise.race([
      owner.ready.then(url => ({ url }), () => owner.exit),
      owner.exit,
    ])
    assert.equal(first.url, undefined, "Invalid dependency unexpectedly produced a ready receipt")
    assert.ok(Number.isInteger(first.code) && first.code !== 0)
    assert.match(owner.diagnostic, errorPattern)
    console.log(`NEGATIVE exit=${first.code} ${owner.diagnostic}`)
  } finally {
    if (owner.child.exitCode === null && owner.child.signalCode === null) await owner.close()
  }
}
async function negativeControls({ rootBinary, chatBinary, rootCwd, chatCwd, root, rootConfig, env }) {
  const rootEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("HH_")))
  rootEnv.HH_ROOT_API_TOKEN = randomBytes(32).toString("hex")
  const missing = join(rootConfig, "missing-runtime.toml")
  const rootArgs = ["--installation", root, "--host", "127.0.0.1", "--port", "0", "--supervised", "true",
    "--runtime-config", missing]
  await expectRejected(rootBinary, rootArgs, rootCwd, rootEnv, "root_control_ready", /Cannot read configuration.*missing-runtime\.toml/)
  const chatEnv = { ...env, HH_ROOT_API_TOKEN: rootEnv.HH_ROOT_API_TOKEN }
  delete chatEnv.HH_CHAT_APP_ROOT
  // Existing config at the binary's parent must not trigger implicit discovery.
  const chatArgs = ["--root-url", "http://127.0.0.1:1"]
  await expectRejected(chatBinary, chatArgs, chatCwd, chatEnv, "chat_control_ready", /explicit HH_CHAT_APP_ROOT/)
  await expectRejected(chatBinary, chatArgs, chatCwd, { ...env, HH_ROOT_API_TOKEN: rootEnv.HH_ROOT_API_TOKEN,
    HH_CHAT_NATIVE_EXECUTABLE: join(chatCwd, "missing-native.exe") }, "chat_control_ready", /missing-native\.exe/)
}
test("physical standalone owners and production supervisor", { timeout: 180000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), "hh-backend001-launcher-"))
  let child, output = ""
  try {
    const root = join(base, "root-install")
    const chat = join(base, "chat-install")
    const supervisor = join(base, "supervisor")
    const rootCwd = join(base, "root-cwd")
    const chatCwd = join(base, "chat-cwd")
    const repo = join(base, "empty-repository")
    const metadata = join(base, "chat-storage")
    const database = join(base, "root-storage")
    const home = join(base, "fixture-home")
    const temp = join(base, "fixture-temp")
    const exe = process.platform === "win32" ? ".exe" : ""
    for (const path of [supervisor, rootCwd, chatCwd, repo, home, temp])
      await mkdir(path)
    const pins = await Promise.all([
      artifact("HH_ROOT_EXECUTABLE", join(root, "bin", "hh-root-transport-g4" + exe)),
      artifact("HH_CHAT_EXECUTABLE", join(chat, "bin", "hh-chat-backend" + exe)),
      artifact("HH_NATIVE_EXECUTABLE", join(base, "native", "homegrowth_harness" + extname(process.env.HH_NATIVE_EXECUTABLE ?? exe))),
    ])
    const [rootBinary, chatBinary, native] = pins.map(pin => pin.destination)
    const rootConfig = join(root, "configs")
    const chatConfig = join(chat, "configs")
    await commonConfig(rootConfig, native)
    await commonConfig(chatConfig, native)
    await writeFile(join(rootConfig, "backend.toml"), `[storage]\nconversation_root=${q(database)}\ncatalog_db=${q(join(database, "catalog.sqlite"))}\n`)
    await writeFile(join(chatConfig, "chat-workspace.toml"), `[storage]\nworkspace_db_directory=${q(metadata)}\n[startup]\ninitial_repository_path=${q(repo)}\ninitial_conversation_id='backend001-launcher'\n`)
    await writeFile(join(chatConfig, "providers.toml"), "[[provider]]\nid='fixture-provider'\ntransport='http_sse'\n")
    await writeFile(join(chatConfig, "settings.toml"), "active_model='fixture-model'\n[[model]]\nmodel_id='fixture-model'\nname='Fixture'\nprovider_id='fixture-provider'\nprotocol_id='mock_chat'\ncredential_id='unused-fixture'\nactive_endpoint='https://example.invalid'\ncontext_limit=10000\ncompact_threshold=8000\ncompaction_prompt_path='prompt.txt'\nreasoning_efforts=['low']\nreasoning_effort='low'\n")
    await writeFile(join(chatConfig, "prompt.txt"), "Bootstrap only; no provider calls.")
    // Some Chat local operations resolve model config relative to runtime.
    // No renderer bundle or TypeScript business runtime is present.
    for (const name of ["start-all.mjs", "runtime-install.mjs", "backend-launch-config.mjs"])
      await copyFile(join(scripts, name), join(supervisor, name))
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      ["SYSTEMROOT", "WINDIR", "PATH", "COMSPEC", "PATHEXT"].includes(k.toUpperCase())))
    Object.assign(env, {
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp,
      HH_ROOT_API_PORT: String(await freePort()),
      HH_ROOT_EXECUTABLE: rootBinary, HH_CHAT_EXECUTABLE: chatBinary,
      HH_ROOT_INSTALLATION: root, HH_CHAT_APP_ROOT: chat,
      HH_ROOT_CWD: rootCwd, HH_CHAT_CWD: chatCwd,
      HH_ROOT_NATIVE_CONFIG: join(rootConfig, "runtimev2.toml"),
      HH_CHAT_RUNTIME_PATH: join(chatConfig, "runtimev2.toml"),
      HH_ROOT_PROTOCOL_PATH: join(rootConfig, "model_protocol.json"),
      HH_CHAT_PROTOCOL_PATH: join(chatConfig, "model_protocol.json"),
      HH_ROOT_DATABASE: database, HH_CHAT_WORKSPACE_ROOT: metadata,
      HH_CHAT_INITIAL_REPOSITORY: repo, HH_CHAT_NATIVE_EXECUTABLE: native,
      HH_CHAT_MCP_CONFIG_PATH: join(chatConfig, "mcp.toml"),
      ...(process.platform === "win32" ? { HH_BACKEND_PROCESS_TREE_AUDIT: "1" } : {}),
    })
    child = spawn(process.execPath, [join(supervisor, "start-all.mjs"), "--check-backends"], {
      cwd: supervisor, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    })
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", data => { output += data })
    const code = await new Promise((done, fail) => {
      child.once("error", fail)
      child.once("close", done)
    })
    console.log(output)
    assert.equal(code, 0, output)
    const frames = output.split(/\r?\n/).filter(line => line.startsWith("{"))
      .map(line => JSON.parse(line))
    const receipts = frames.filter(frame => frame.type === "stack_backend_ready")
    assert.equal(receipts.length, 2)
    assert.deepEqual(receipts.map(frame => frame.owner), ["Root", "Chat"])
    assert.deepEqual(receipts.map(frame => frame.executable), [rootBinary, chatBinary])
    assert.deepEqual(receipts.map(frame => frame.cwd), [rootCwd, chatCwd])
    assert.ok(receipts.every(frame => Number.isInteger(frame.pid) && frame.pid > 0))
    assert.notEqual(receipts[0].pid, receipts[1].pid)
    assert.notEqual(new URL(receipts[0].url).port, new URL(receipts[1].url).port)
    if (process.platform === "win32") {
      const audit = frames.find(frame => frame.type === "stack_backend_process_tree")
      assert.ok(audit, "Missing OS process-tree evidence")
      assert.equal(audit.supervisorPid, child.pid)
      for (const receipt of receipts) {
        const row = audit.tree.find(row => row.ProcessId === receipt.pid)
        assert.equal(row?.ParentProcessId, child.pid)
        assert.equal(resolve(row.ExecutablePath).toLowerCase(), receipt.executable.toLowerCase())
      }
      assert.ok(!audit.tree.some(row => row.ProcessId !== child.pid && /^(node|bun|electron)(\.exe)?$/i.test(row.Name)))
    }
    assert.match(output, /Actual Rust backend bootstrap PASS/)
    assert.match(output, /Da dung cac tien trinh do script tao/)
    assert.deepEqual(await readdir(repo), [])
    await t.test("standalone Root/Chat lifecycle and peer unavailable", () =>
      lifecycle({ base, rootBinary, chatBinary, rootCwd, chatCwd, root, rootConfig, chatConfig, env, native }))
    await t.test("declared missing dependencies fail closed, no parent discovery", () =>
      negativeControls({ rootBinary, chatBinary, rootCwd, chatCwd, root, rootConfig, env }))
    for (const pin of pins) {
      assert.equal(await hash(pin.original), pin.before)
      assert.equal(await hash(pin.destination), pin.before)
      console.log(`SHA256 ${pin.before} ${pin.destination}`)
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
