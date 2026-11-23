import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runWorkspaceToolDispatchService } from "../../package/chat-workspace/src/backend/tool_dispatch.public.ts"
import { createToolDispatchBroker } from "../src/backend/tool_dispatch_broker.ts"

const nativeScript = [
  'let pending="";process.stdin.setEncoding("utf8");',
  'const reply=value=>process.stdout.write(JSON.stringify(value)+"\\n");',
  'process.stdin.on("data",chunk=>{pending+=chunk;for(;;){',
  'const offset=pending.indexOf("\\n");if(offset<0)break;',
  'const item=JSON.parse(pending.slice(0,offset));pending=pending.slice(offset+1);',
  'if(item.operation==="init")reply({version:1,operation:"ready",error:null});',
  'else if(item.operation==="execute"){',
  'const content=JSON.stringify({version:1,tool:"Read",call_id:item.call.id,',
  'results:[{ok:true,value:{output:"r".repeat(145855)},error:null}]});',
  'reply({version:1,id:item.id,error:null,result:{tool_call:item.call,',
  'result_message:{role:"tool",tool_call_id:item.call.id,content}}});',
  '}else if(item.operation==="close"){',
  'reply({version:1,id:item.id,error:null,operation:"closed"});process.exit(0);',
  '}}});',
].join("\n")

const unrelatedError = {
  source: "backend", operation: "tool_dispatch_event", type: "dependency_error",
  message: "Simulated Root event persistence failure", data: [{ code: "database_error" }], causes: [],
}

async function limited(promise, label, timeoutMs = 6000) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(label + " timed out")), timeoutMs)
    })])
  } finally { clearTimeout(timer) }
}

async function scenario(parentFailure) {
  const directory = await mkdtemp(join(tmpdir(), "hh-tool-stale-event-"))
  const repository = join(directory, "workspace")
  const runtimePath = join(directory, "runtime.toml")
  await mkdir(repository)
  await writeFile(runtimePath,
    'version = 2\n[runtime]\ntool_dispatcher_executable = { path = "native.exe", arguments = [] }\n')
  const broker = createToolDispatchBroker()
  const issuedRoutes = new Map()
  const clientAbort = new AbortController()
  const firstAbort = new AbortController()
  const firstCall = { id: "execute-parent", type: "function", function: {
    name: "Execute", arguments: JSON.stringify({ calls: [
      { id: "read-child", tool: "Read", data: { path: "test.txt" } },
    ] }),
  } }
  const secondCall = { id: "independent-read", type: "function",
    function: { name: "Read", arguments: '{"path":"other.txt"}' } }
  let childPublished = false
  const root = createServer(async (request, response) => {
    let result
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const packet = JSON.parse(Buffer.concat(chunks).toString("utf8")).request
      switch (packet.method) {
        case "tool_dispatch_next":
          result = await broker.next(25)
          if (result && !Object.hasOwn(result, "kind")) issuedRoutes.set(result.id, {
            conversationId: result.conversationId, sendId: result.sendId,
            turnId: result.turnId, toolIndex: result.toolIndex,
            toolCallId: result.toolCall.id,
          })
          break
        case "tool_dispatch_started":
          result = broker.started(packet.id, packet.result)
          break
        case "tool_dispatch_event":
          if (packet.event.type === "tool_batch_result") {
            assert.equal(packet.event.data.batch_parent_call_id, firstCall.id)
            childPublished = true
            // Root cancelled the in-flight dispatch after the child was
            // durably accepted, while Workspace still builds its Execute reply.
            if (parentFailure === "unrelated") throw unrelatedError
            result = broker.submitEvent(packet.id, issuedRoutes.get(packet.id), packet.event)
            firstAbort.abort()
          } else result = broker.submitEvent(packet.id, issuedRoutes.get(packet.id), packet.event)
          break
        case "tool_dispatch_result":
          result = broker.submit(packet.id, issuedRoutes.get(packet.id), packet.result)
          break
        default:
          throw Error("Unexpected tool dispatch method: " + packet.method)
      }
      result = await result
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ value: result, error: null }))
    } catch (cause) {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ value: null, error: cause }))
    }
  })
  let running
  try {
    await new Promise(resolve => root.listen(0, "127.0.0.1", resolve))
    const address = root.address()
    assert.ok(address && typeof address === "object")
    const policy = {
      workspace_path: repository, runtime_path: runtimePath,
      network_access: "none", workspace_read_only: false, host_loopback: false,
      write_paths: [], filesystem_permissions: [],
      tool_definitions: [{ type: "function", function: { name: "Read", parameters: {} } }],
      tool_result_timeout_ms: 4294967295,
    }
    running = runWorkspaceToolDispatchService({
      rootUrl: `http://127.0.0.1:${address.port}/${"a".repeat(48)}/index.html`,
      shutdownSignal: clientAbort.signal,
      resolvePolicy: async () => ({ policy, release: async () => {} }),
      launch: (_path, _args, cwd) => spawn(process.execPath, ["-e", nativeScript],
        { cwd, stdio: ["pipe", "pipe", "pipe"] }),
    })
    // Observing the rejection immediately avoids an unhandled Promise while
    // the test checks that a second independent Send can still be dispatched.
    let serviceSettled = false
    const completion = running.then(() => ({ error: null }), error => ({ error }))
      .finally(() => { serviceSettled = true })
    const prepareFirst = broker.prepare("c1", "s1", new AbortController().signal)
    await limited(prepareFirst, "first resident readiness")
    const firstDispatch = broker.dispatch({
      conversationId: "c1", sendId: "s1", turnId: "1", toolIndex: "0",
      toolCall: firstCall, trustedUnsandboxed: false,
      approvedChildren: [], approvedWritePaths: [],
    }, firstAbort.signal)
    const first = parentFailure === "unrelated"
      ? await limited(firstDispatch, "original progress transport error")
      : await limited(assert.rejects(firstDispatch, cause =>
        cause.operation === "tool_dispatch" && cause.message.includes("cancelled")),
      "cancelled first dispatch")
    assert.equal(childPublished, true)
    if (parentFailure === "unrelated") {
      assert.equal(first.error, null,
        "a failed progress-only HTTP event cannot replace the native tool result")
      assert.equal(first.value.tool_call.id, firstCall.id)
    }
    // This second Send is unrelated to the cancelled parent. If the stale
    // HTTP event poisoned the service, neither readiness nor its result returns.
    const prepareSecond = broker.prepare("c2", "s2", new AbortController().signal)
    await limited(prepareSecond, "second resident readiness")
    const secondDispatch = broker.dispatch({
      conversationId: "c2", sendId: "s2", turnId: "1", toolIndex: "0",
      toolCall: secondCall, trustedUnsandboxed: false,
      approvedChildren: [], approvedWritePaths: [],
    }, new AbortController().signal)
    const second = await limited(secondDispatch, "independent second dispatch")
    assert.equal(second.error, null)
    assert.equal(second.value.tool_call.id, secondCall.id)
    assert.equal(serviceSettled, false,
      "cancelled parent must not terminate the Workspace service")
  } finally {
    clientAbort.abort()
    broker.close()
    if (running) await limited(running.catch(() => undefined), "dispatcher teardown")
    await new Promise(resolve => root.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
}

test("stale Root cancellation after Execute child result preserves the Workspace service",
  { timeout: 20000 }, async () => scenario("stale"))
test("failed progress-only HTTP event preserves native result and later Sends",
  { timeout: 20000 }, async () => scenario("unrelated"))
