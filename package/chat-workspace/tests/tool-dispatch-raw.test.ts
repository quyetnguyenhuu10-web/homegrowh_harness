import { test, expect } from "bun:test"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { resolve } from "node:path"
import { stat } from "node:fs/promises"
import { mkdtemp, writeFile, readFile, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createToolStatusParser } from "@hh/tool-status"
import { createWorkspaceToolDispatcher, exactRootEndpoint,
  runWorkspaceToolDispatchService } from "../src/backend/tool_dispatch.public.js"

const toolStatusRules = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")),
  "utf8"))
const toolStatus = createToolStatusParser(toolStatusRules)

test("Root requires an exact bearer path, and remote dispatch requires TLS plus client auth", async () => {
  const token = "a".repeat(48)
  expect(exactRootEndpoint(`http://127.0.0.1:45321/${token}/index.html`).href)
    .toBe(`http://127.0.0.1:45321/${token}/api`)
  expect(exactRootEndpoint(`https://root.example.com/${token}/index.html`).href)
    .toBe(`https://root.example.com/${token}/api`)
  await expect(runWorkspaceToolDispatchService({
    rootUrl: `https://root.example.com/${token}/index.html`,
    resolvePolicy: async () => ({ policy: {}, release: async () => {} }),
  })).rejects.toMatchObject({ source: "chat_workspace", operation: "tool_dispatch_http" })
  for (const url of [
    "", "http://localhost:45321/" + token + "/index.html",
    "http://127.0.0.1:45321/index.html",
    "http://127.0.0.1:45321/" + token + "/index.html?debug=1",
    "http://192.168.1.1:45321/" + token + "/index.html",
    "http://root.example.com/" + token + "/index.html",
    "https://user:secret@root.example.com/" + token + "/index.html",
  ]) expect(() => exactRootEndpoint(url)).toThrow()
})

test("remote HTTPS request supplies client owner credential and rejects redirect forwarding", async () => {
  const token = "a".repeat(48)
  const ownerToken = "e".repeat(64)
  const controller = new AbortController()
  const fetchOriginal = globalThis.fetch
  let captured: { url: string; headers?: HeadersInit; redirect?: RequestRedirect;
    credentials?: RequestCredentials } | undefined
  try {
    globalThis.fetch = async (input, init) => {
      captured = { url: String(input), headers: init?.headers,
        redirect: init?.redirect, credentials: init?.credentials }
      controller.abort()
      return new Response(JSON.stringify({ value: null, error: null }), {
        status: 200, headers: { "Content-Type": "application/json" },
      })
    }
    await runWorkspaceToolDispatchService({
      rootUrl: `https://root.example.com/${token}/index.html`,
      ownerToken, shutdownSignal: controller.signal,
      resolvePolicy: async () => ({ policy: {}, release: async () => {} }),
    })
  } finally {
    globalThis.fetch = fetchOriginal
  }
  expect(captured?.url).toBe(`https://root.example.com/${token}/api`)
  expect(new Headers(captured?.headers).get("x-hh-gateway-owner")).toBe(ownerToken)
  expect(captured?.redirect).toBe("error")
  expect(captured?.credentials).toBe("omit")
})

test("Chat Workspace delivers original native dispatcher JSON unchanged, preserves resident and closes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-native-http-workspace-"))
  await mkdir(join(directory, "repo"))
  const config = join(directory, "runtime.toml")
  await writeFile(config, `version = 2\n[runtime]\ntool_dispatcher_executable = { path = "native.exe", arguments = ["--", "tool_dispatcher"] }\n`)
  const script = [
    'let incoming="";let grants=[]',
    'process.stdin.setEncoding("utf8")',
    'process.stdin.on("data", data=> {incoming+=data;for(;;){',
    '  const index=incoming.indexOf("\\n");if(index<0)break',
    '  const line=incoming.slice(0,index);incoming=incoming.slice(index+1)',
    '  const value=JSON.parse(line)',
    '  const out=(body)=>process.stdout.write(JSON.stringify(body)+"\\n")',
    '  if(value.operation==="init")out({version:1,operation:"ready",error:null})',
    '  else if(value.operation==="execute"){',
    '    const original="opaque " + value.call.id + " \\u2603\\n" + value.call.function.arguments',
    '    out({version:1,operation:"event",event:{package:"tool_runtime",level:"info",type:"tool_step",references:[],data:{raw:true,grants}}})',
    '    out({version:1,id:value.id,error:null,result:{',
    '      tool_call:value.call,result_message:{role:"tool",tool_call_id:value.call.id,content:original,meta:{nested:[1,null,"x"]}}}})',
    '  }else if(value.operation==="reconfigure"){grants=value.write_paths;out({version:1,id:value.id,operation:"reconfigured",error:null})}',
    '  else if(value.operation==="close"){out({version:1,id:value.id,operation:"closed",error:null});process.exit(0)}',
    '}})',
  ].join("\n")
  let starts = 0
  const events: unknown[] = []
  const dispatcher = createWorkspaceToolDispatcher({
    resolvePolicy: async () => ({ policy, release: async () => {} }),
    launch: (_path, _args, cwd) => {
      starts++
      return spawn(process.execPath, ["-e", script], { cwd, stdio: ["pipe", "pipe", "pipe"] })
    },
    onEvent: async event => { events.push(event) },
  })
  const policy = {
    runtime_path: config, workspace_path: join(directory, "repo"),
    network_access: "none", workspace_read_only: false, host_loopback: false,
    write_paths: [], filesystem_permissions: [],
    tool_definitions: [{ type: "function", function: { name: "Read", parameters: {} } }],
    tool_result_timeout_ms: 4294967295, terminal_owner_id: "conversation-1", conversation_id: "conversation-1",
    tool_groups: {},
  }
  try {
    const before = { id: "not-ready", type: "function",
      function: { name: "Read", arguments: "{}" } }
    await expect(dispatcher.run({ id: "early", conversationId: "conversation-1",
      sendId: "send-1", turnId: "1", toolIndex: "0", toolCall: before,
      trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
    })).rejects.toThrow("not started before the model Request")
    expect(starts).toBe(0)
    await dispatcher.prepare({ kind: "start", id: "prepare",
      conversationId: "conversation-1", sendId: "send-1" })
    expect(starts).toBe(1)
    for (const id of ["first", "second", "granted", "revoked"]) {
      const call = { id, type: "function", function: { name: "Read", arguments: '{"path":"file.txt"}' } }
      const value = await dispatcher.run({
        id, conversationId: "conversation-1", sendId: "send-1", turnId: "2", toolIndex: "0",
        toolCall: call, trustedUnsandboxed: false, approvedChildren: [],
        approvedWritePaths: id === "granted" ? [join(directory, "repo")] : [],
      })
      expect(value?.tool_call).toEqual(call)
      expect(value?.result_message).toEqual({
        role: "tool", tool_call_id: id,
        content: "opaque " + id + " ☃\n" + '{"path":"file.txt"}',
        meta: { nested: [1, null, "x"] },
      })
    }
    expect(starts).toBe(1)
    expect(events).toHaveLength(4)
    expect(events.map(event => (event as {data:{grants:string[]}}).data.grants))
      .toEqual([[], [], [join(directory, "repo")], [join(directory, "repo")]])
    const hostCall = { id: "extension-direct", type: "function",
      function: { name: "ExtensionList", arguments: "{}" } }
    const hostValue = { extensions: [{ id: "example" }] }
    const hostResult = await dispatcher.run({
      id: "host-direct", conversationId: "conversation-1", sendId: "send-1",
      turnId: "3", toolIndex: "0", toolCall: hostCall, trustedUnsandboxed: false,
      approvedChildren: [], approvedWritePaths: [],
      hostOutcome: { value: hostValue, error: null },
    })
    expect(hostResult).toEqual({ tool_call: hostCall,
      result_message: { role: "tool", tool_call_id: hostCall.id,
        content: JSON.stringify(hostValue) } })
    const items = [
      { id: "list", tool: "ExtensionList", data: {} },
      { id: "open", tool: "ExtensionOpen", data: { extensionId: "example" } },
    ]
    // Required Execute reason is presentation metadata only. It must not
    // cause a native launch or change any child ID, arguments or permissions.
    for (const args of [
      { calls: [{ id: "bad", tool: "Read", data: {} }] },
      { reason: "legacy", calls: [{ id: "bad", tool: "Read", data: {} }] },
      { statusMessage: "  ", calls: [{ id: "bad", tool: "Read", data: {} }] },
      { statusMessage: "Checking a tool", calls: [{ id: "bad", tool: "Read", data: {} }], extra: true },
    ]) {
      const invalidCall = { id: "invalid-reason", type: "function",
        function: { name: "Execute", arguments: JSON.stringify(args) } }
      const rejected = await dispatcher.run({ id: "reject-" + JSON.stringify(args),
        conversationId: "conversation-1", sendId: "send-1",
        turnId: "4", toolIndex: "0", toolCall: invalidCall,
        trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [] })
      expect(rejected?.tool_call).toEqual(invalidCall)
      expect(JSON.stringify(rejected?.result_message.content)).toContain("requires nonempty statusMessage")
    }
    const batchCall = { id: "extension-batch", type: "function",
      function: { name: "Execute", arguments: JSON.stringify({ statusMessage: "Đang kiểm tra batch Extension", calls: items }) } }
    const batchValue = { results: [
      { id: "list", value: hostValue, error: null },
      { id: "open", value: { opened: true }, error: null },
    ] }
    const batchResult = await dispatcher.run({
      id: "host-batch", conversationId: "conversation-1", sendId: "send-1",
      turnId: "4", toolIndex: "0", toolCall: batchCall, trustedUnsandboxed: false,
      approvedChildren: [], approvedWritePaths: [],
      hostOutcome: { value: batchValue, error: null },
    })
    expect(batchResult?.result_message.content).toBe(JSON.stringify(batchValue))
    expect(events.slice(4).map(item => (item as {type:string}).type)).toEqual([
      "tool_batch_snapshot", "tool_batch_result",
      "tool_batch_snapshot", "tool_batch_result",
    ])
    expect(events.slice(4).every(item => (item as {package:string}).package === "sessions_v2")).toBe(true)
    expect((events[4] as {data:Record<string,unknown>}).data).toEqual({
      turn_id: "4", tool_index: "0", ready: true,
      tool_call: { id: "extension-batch/child/0", type: "function",
        function: { name: "ExtensionList", arguments: "{}" } },
      batch_parent_call_id: "extension-batch", batch_child_id: "list",
    })
    expect((events[5] as {data:Record<string,unknown>}).data).toEqual({
      call_id: "extension-batch/child/0", result: {
        role: "tool", tool_call_id: "extension-batch/child/0",
        content: JSON.stringify(hostValue),
      },
      batch_parent_call_id: "extension-batch", batch_child_id: "list",
    })
    const denied = { source: "sessions_v2", operation: "terminal_unsandboxed",
      type: "permission_denied", message: "Explicit user refusal", data: [], causes: [] }
    await expect(dispatcher.run({
      id: "host-denied", conversationId: "conversation-1", sendId: "send-1",
      turnId: "5", toolIndex: "0",
      toolCall: { id: "terminal-denied", type: "function",
        function: { name: "TerminalRun", arguments: '{"sandbox":false}' } },
      trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
      hostOutcome: { value: null, error: denied },
    })).rejects.toEqual(denied)
    expect(await dispatcher.run({
      kind: "close", id: "closed", conversationId: "conversation-1", sendId: "send-1",
    })).toBeNull()
  } finally {
    await dispatcher.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("Execute preserves original native child JSON, six-field errors, EventPort and images", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-execute-result-parity-"))
  const repo = join(directory, "repo")
  await mkdir(repo)
  const runtime = join(directory, "runtime.toml")
  await writeFile(runtime, 'version = 2\n[runtime]\ntool_dispatcher_executable = { path = "native.exe", arguments = [] }\n')
  const nativeError = { source: "tool_runtime", operation: "read", type: "file_not_found",
    message: "Original native read failure", data: [{ path: "missing.txt", os_code: 2 }],
    causes: [{ source: "filesystem", operation: "open", type: "system_error",
      message: "Original OS error", data: [{ errno: 2 }], causes: [] }] }
  const image = { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }
  const code = [
    "let data='';process.stdin.setEncoding('utf8')",
    "const send=value=>process.stdout.write(JSON.stringify(value)+'\\n')",
    "const failure=" + JSON.stringify(nativeError),
    "const image=" + JSON.stringify(image),
    "process.stdin.on('data',chunk=>{data+=chunk;for(;;){",
    "const end=data.indexOf('\\n');if(end<0)break;",
    "const packet=JSON.parse(data.slice(0,end));data=data.slice(end+1);",
    "if(packet.operation==='init'){send({version:1,operation:'ready',error:null});continue}",
    "if(packet.operation==='close'){send({version:1,id:packet.id,operation:'closed',error:null});process.exit(0);continue}",
    "if(packet.operation!=='execute')continue;",
    "const call=packet.call;const index=Number(call.id.split('/').at(-1));let content;",
    "if(index===0)content=JSON.stringify({version:1,tool:'read',call_id:call.id,results:[",
    "{ok:true,value:{output:'original file contents'},error:null}]})",
    "else if(index===1)content=JSON.stringify({version:1,tool:null,call_id:call.id,results:[",
    "{ok:false,value:null,error:failure}]})",
    "else if(index===2)content=JSON.stringify({status:'error',error:failure})",
    "else content=[{type:'input_text',text:JSON.stringify({version:1,tool:'view_image',call_id:call.id,results:[",
    "{ok:true,value:{width:2,height:3},error:null}]})},image]",
    "send({version:1,id:packet.id,error:null,result:{tool_call:call,result_message:{",
    "role:'tool',tool_call_id:call.id,content}}})",
    "}})",
  ].join("\n")
  const frames: Array<{ package: string; type: string; references: unknown[];
    data: Record<string, unknown> }> = []
  const dispatcher = createWorkspaceToolDispatcher({
    resolvePolicy: async () => ({ policy: {
      workspace_path: repo, runtime_path: runtime,
      network_access: "none", workspace_read_only: false, host_loopback: false,
      write_paths: [], filesystem_permissions: [], tool_definitions: [
        { type: "function", function: { name: "read", parameters: {} } },
        { type: "function", function: { name: "view_image", parameters: {} } },
      ], tool_result_timeout_ms: 4294967295,
      conversation_id: "c1", terminal_owner_id: "c1", tool_groups: {},
    }, release: async () => {} }),
    launch: (_path, _args, cwd) =>
      spawn(process.execPath, ["-e", code], { cwd, stdio: ["pipe", "pipe", "pipe"] }),
    onEvent: async event => { frames.push(event as typeof frames[number]) },
  })
  try {
    await dispatcher.prepare({ kind: "start", id: "start", conversationId: "c1", sendId: "s1" })
    const items = [
      { id: "good", tool: "read", data: { reads: [{ filePath: "hello.txt" }] } },
      { id: "native-failure", tool: "read", data: { reads: [{ filePath: "missing.txt" }] } },
      { id: "group-failure", tool: "read", data: { reads: [{ filePath: "other.txt" }] } },
      { id: "picture", tool: "view_image", data: { images: [{ path: "image.png" }] } },
    ]
    const provider = { id: "provider-execute-original", type: "function", function: {
      name: "Execute", arguments: JSON.stringify({ statusMessage: "Đang kiểm tra kết quả native theo từng child", calls: items }),
    } }
    const reply = await dispatcher.run({ id: "job", conversationId: "c1", sendId: "s1",
      turnId: "8", toolIndex: "2", toolCall: provider, trustedUnsandboxed: false,
      approvedChildren: [], approvedWritePaths: [] })
    expect(reply?.tool_call).toEqual(provider)
    expect(reply?.result_message.tool_call_id).toBe(provider.id)
    const parts = reply?.result_message.content
    expect(Array.isArray(parts)).toBe(true)
    if (!Array.isArray(parts)) throw Error("Original input_image parts were flattened")
    expect(parts).toHaveLength(2)
    expect(parts[1]).toEqual(image)
    const aggregate = JSON.parse(parts[0]!.text)
    const records = aggregate.results as Array<{ id: string; tool: string; value: unknown; error: unknown }>
    expect(records.map(record => [record.id, record.tool])).toEqual(items.map(item => [item.id, item.tool]))
    const childId = (index: number) => provider.id + "/child/" + index
    const successRaw = { version: 1, tool: "read", call_id: childId(0),
      results: [{ ok: true, value: { output: "original file contents" }, error: null }] }
    const timeoutRaw = { version: 1, tool: null, call_id: childId(1),
      results: [{ ok: false, value: null, error: nativeError }] }
    expect(records[0]).toEqual({ id: "good", tool: "read", value: successRaw, error: null })
    expect(records[1]).toEqual({ id: "native-failure", tool: "read",
      value: timeoutRaw, error: nativeError })
    // Original C++ group_result puts status:error at the top level. C++
    // to_record extracts its error and clears its value; this must NOT become
    // the quoted content string with error:null as before.
    expect(records[2]).toEqual({ id: "group-failure", tool: "read",
      value: null, error: nativeError })
    expect(records[3]).toEqual({ id: "picture", tool: "view_image", value: [
      { type: "input_text", text: JSON.stringify({
        version: 1, tool: "view_image", call_id: childId(3),
        results: [{ ok: true, value: { width: 2, height: 3 }, error: null }],
      }) }, { type: "input_image", attached: true },
    ], error: null })
    expect(aggregate.modelText).toContain("[good] read\n" + JSON.stringify(successRaw))
    expect(aggregate.modelText).toContain("[native-failure] read\n" + JSON.stringify(timeoutRaw))
    expect(aggregate.modelText).toContain("[group-failure] read\n" +
      JSON.stringify({ status: "error", error: nativeError }))
    expect(frames.map(event => event.type)).toEqual(items.flatMap(() =>
      ["tool_batch_snapshot", "tool_batch_result"]))
    const results = frames.filter(event => event.type === "tool_batch_result")
    for (let index = 0; index < results.length; index++) {
      const event = results[index]!
      expect(event.package).toBe("sessions_v2")
      expect(event.references).toEqual([])
      expect(event.data.call_id).toBe(childId(index))
      const native = event.data.result as { role: string; tool_call_id: string; content: unknown }
      expect(native.role).toBe("tool")
      expect(native.tool_call_id).toBe(childId(index))
      if (index === 0) expect(JSON.parse(native.content as string)).toEqual(successRaw)
      if (index === 1) expect(JSON.parse(native.content as string)).toEqual(timeoutRaw)
      if (index === 3) expect(native.content).toEqual([
        records[3]!.value[0], image,
      ])
    }
    const shownSuccess = toolStatus.parse({ source: "sessions_v2", type: "tool_batch_result",
      data: results[0]!.data })
    const shownFailure = toolStatus.parse({ source: "sessions_v2", type: "tool_batch_result",
      data: results[1]!.data })
    const shownImage = toolStatus.parse({ source: "sessions_v2", type: "tool_batch_result",
      data: results[3]!.data })
    if (shownSuccess?.kind !== "result" || shownFailure?.kind !== "result"
      || shownImage?.kind !== "result") throw Error("Original Tool Status lost Execute children")
    expect(shownSuccess.result.success).toBe(true)
    expect(shownSuccess.result.value).toEqual({ output: "original file contents" })
    expect(shownFailure.result.success).toBe(false)
    expect(shownFailure.result.error).toEqual(nativeError)
    expect(shownFailure.result.failureMessage).toBe(nativeError.message)
    expect(shownImage.result.imageSrc).toBe(image.image_url)
    // ToolCatalog's own validation error must use the SAME timeout envelope,
    // not status:error which the original Tool Status DSL treats as success.
    const malformed = { id: "provider-malformed", type: "function",
      function: { name: "ToolCatalog", arguments: "{}" } }
    const failed = await dispatcher.run({ id: "malformed", conversationId: "c1", sendId: "s1",
      turnId: "8", toolIndex: "3", toolCall: malformed, trustedUnsandboxed: false,
      approvedChildren: [], approvedWritePaths: [] })
    expect(failed?.tool_call).toEqual(malformed)
    const decoded = JSON.parse(failed?.result_message.content as string)
    expect(decoded).toMatchObject({ version: 1, tool: null, call_id: malformed.id,
      results: [{ ok: false, value: null }] })
    const nativeFailure = toolStatus.normalize(failed?.result_message.content)
    expect(nativeFailure.success).toBe(false)
    expect(nativeFailure.error).toEqual(decoded.results[0].error)
    // The trusted Host returns original child Result pairs. A failed
    // ExtensionList child is published through the same existing batch
    // EventPort and native timeout envelope rather than a new status schema.
    const hostCall = { id: "provider-host-batch", type: "function", function: {
      name: "Execute", arguments: JSON.stringify({ statusMessage: "Đang kiểm tra child Extension thất bại", calls: [
        { id: "extension-failed", tool: "ExtensionList", data: {} },
      ] }),
    } }
    const hostResult = { results: [{ id: "extension-failed",
      value: null, error: nativeError }], modelText: "Unchanged Host model context" }
    const frameStart = frames.length
    const trusted = await dispatcher.run({ id: "host-job", conversationId: "c1",
      sendId: "s1", turnId: "8", toolIndex: "4", toolCall: hostCall,
      hostOutcome: { value: hostResult, error: null }, trustedUnsandboxed: false,
      approvedChildren: [], approvedWritePaths: [] })
    expect(trusted?.tool_call).toEqual(hostCall)
    expect(JSON.parse(trusted?.result_message.content as string)).toEqual(hostResult)
    const published = frames.slice(frameStart)
    expect(published.map(event => event.type)).toEqual([
      "tool_batch_snapshot", "tool_batch_result",
    ])
    const hostChild = published[1]!.data.result as { role: string; tool_call_id: string; content: string }
    expect(hostChild.tool_call_id).toBe(hostCall.id + "/child/0")
    expect(JSON.parse(hostChild.content)).toEqual({ version: 1, tool: null,
      call_id: hostChild.tool_call_id, results: [{
        ok: false, value: null, error: nativeError,
      }] })
    const displayed = toolStatus.parse({ source: "sessions_v2",
      type: "tool_batch_result", data: published[1]!.data })
    if (displayed?.kind !== "result") throw Error("Original Tool Status lost Host Execute child")
    expect(displayed.result.success).toBe(false)
    expect(displayed.result.error).toEqual(nativeError)
  } finally {
    await dispatcher.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("failed native init retains all six error fields and terminates before lease release", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-dispatch-init-error-"))
  await mkdir(join(directory, "repo"))
  const runtime = join(directory, "runtime.toml")
  await writeFile(runtime, 'version = 2\n[runtime]\ntool_dispatcher_executable = { path = "native.exe", arguments = [] }\n')
  const original = { source: "tool_dispatcher", operation: "init", type: "permission_denied",
    message: "Original native access denial", data: [{ native_code: 5 }],
    causes: [{ source: "account_sandbox", operation: "grant", type: "system_error",
      message: "Win32 denied", data: [{ win32: 5 }], causes: [] }] }
  const script = [
    'let input="";process.stdin.setEncoding("utf8")',
    'process.stdin.on("data",s=>{input+=s;if(input.includes("\\n"))',
    'process.stdout.write(JSON.stringify({version:1,operation:"ready",error:'+JSON.stringify(original)+'})+"\\n")})',
  ].join("\n")
  let released = 0
  let child: ReturnType<typeof spawn> | undefined
  const dispatcher = createWorkspaceToolDispatcher({
    resolvePolicy: async () => ({ policy: {
      runtime_path: runtime, workspace_path: join(directory, "repo"),
      network_access: "none", host_loopback: false, workspace_read_only: false,
      write_paths: [], filesystem_permissions: [], tool_definitions: [],
      tool_result_timeout_ms: 1000,
    }, release: async () => { released++ } }),
    launch: (_path, _args, cwd) => {
      child = spawn(process.execPath, ["-e", script], { cwd, stdio: ["pipe", "pipe", "pipe"] })
      return child
    },
  })
  try {
    await expect(dispatcher.prepare({ kind: "start", id: "failed-init",
      conversationId: "c1", sendId: "s1" })).rejects.toEqual(original)
    expect(released).toBe(1)
    expect(child?.killed).toBe(true)
  } finally {
    await dispatcher.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("stalled native init times out, stops the child and releases policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-dispatch-init-timeout-"))
  await mkdir(join(directory, "repo"))
  const runtime = join(directory, "runtime.toml")
  await writeFile(runtime, 'version = 2\n[runtime]\ntool_dispatcher_executable = { path = "native.exe", arguments = [] }\n')
  let released = 0
  let child: ReturnType<typeof spawn> | undefined
  const dispatcher = createWorkspaceToolDispatcher({
    startupTimeoutMs: 100,
    resolvePolicy: async () => ({ policy: {
      runtime_path: runtime, workspace_path: join(directory, "repo"),
      network_access: "none", host_loopback: false, workspace_read_only: false,
      write_paths: [], filesystem_permissions: [], tool_definitions: [],
      tool_result_timeout_ms: 1000,
    }, release: async () => { released++ } }),
    launch: (_path, _args, cwd) => {
      child = spawn(process.execPath, ["-e", "process.stdin.resume()"],
        { cwd, stdio: ["pipe", "pipe", "pipe"] })
      return child
    },
  })
  try {
    await expect(dispatcher.prepare({ kind: "start", id: "timed-out",
      conversationId: "c1", sendId: "s1" })).rejects.toMatchObject({
      source: "chat_workspace", operation: "tool_dispatch_init", type: "timeout_error",
      data: [{ timeout_ms: 100 }], causes: [],
    })
    expect(released).toBe(1)
    expect(child?.killed).toBe(true)
  } finally {
    await dispatcher.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("full HTTP loopback worker returns the original native tool result and events to Root", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-tool-http-"))
  const workspace = join(directory, "repo")
  await mkdir(workspace)
  await writeFile(join(directory, "runtime.toml"),
    'version = 2\n[runtime]\ntool_dispatcher_executable = { path = "native.exe", arguments = [] }\n')
  const call = { id: "provider-123", type: "function", function: {
    name: "Read", arguments: '{"path":"read-me.txt"}',
  } }
  const original = { tool_call: call, result_message: {
    role: "tool", tool_call_id: "provider-123",
    content: '{"version":1,"tool":"Read","call_id":"provider-123","results":[{"ok":true,"value":{"contents":"ABC"}}]}',
    metadata: { retained: true, sequence: [0, 7, 18] },
  } }
  const requestId = "11111111-2222-3333-4444-555555555555"
  const token = "f".repeat(48)
  const policy = {
      workspace_path: workspace, runtime_path: join(directory, "runtime.toml"),
      network_access: "none", workspace_read_only: false, host_loopback: false,
      write_paths: [], filesystem_permissions: [], tool_definitions: [
        { type: "function", function: { name: "Read", parameters: {} } },
      ], tool_result_timeout_ms: 4294967295, terminal_owner_id: "c1",
      conversation_id: "c1", tool_groups: {},
  }
  const job = {
    id: requestId, conversationId: "c1", sendId: "s1", turnId: "1", toolIndex: "0",
    toolCall: call, trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
  }
  const jobs: Array<Record<string, unknown>> = [
    { kind: "start", id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      conversationId: "c1", sendId: "s1" },
  ]
  const frames: unknown[] = []
  const eventRoutings: unknown[] = []
  const receivedMethods: string[] = []
  const resultTransmissions: string[] = []
  const controller = new AbortController()
  let settled!: (response: unknown) => void
  const resultReceived = new Promise<unknown>(resolve => { settled = resolve })
  const listener = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const source = Buffer.concat(chunks).toString("utf8")
    const message = JSON.parse(source)
    expect(req.url).toBe("/" + token + "/api")
    const request = message.request
    receivedMethods.push(request.method)
    let value: unknown
    if (request.method === "tool_dispatch_next") value = jobs.shift() ?? null
    else if (request.method === "tool_dispatch_started") {
      expect(request.id).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
      expect(request.result).toEqual({ value: true, error: null })
      jobs.push(job)
      value = true
    }
    else if (request.method === "tool_dispatch_event") {
      frames.push(request.event)
      eventRoutings.push(request.routing)
      value = true
    } else if (request.method === "tool_dispatch_result") {
      resultTransmissions.push(source)
      // Root may commit the first submission and lose its ACK. The same
      // immutable request must be safe to replay without native re-execution.
      if (resultTransmissions.length === 1) {
        res.writeHead(503)
        res.end()
        return
      }
      settled(request)
      value = true
    } else throw Error("Unexpected Root method: " + request.method)
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ value, error: null }))
  })
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve))
  const address = listener.address()
  if (!address || typeof address === "string") throw Error("Invalid fake Root address")
  const code = [
    'let input="";process.stdin.setEncoding("utf8")',
    'process.stdin.on("data",s=>{input+=s;for(;;){',
    'const end=input.indexOf("\\n");if(end<0)break;',
    'const payload=JSON.parse(input.slice(0,end));input=input.slice(end+1);',
    'const output=p=>process.stdout.write(JSON.stringify(p)+"\\n");',
    'if(payload.operation==="init")output({version:1,operation:"ready",error:null});',
    'else if(payload.operation==="execute"){',
    'output({version:1,operation:"event",event:{package:"tool_runtime",level:"info",type:"child_running",references:[],data:{native:true}}});',
    'output({version:1,id:payload.id,error:null,result:'+JSON.stringify(original)+'});',
    '}else if(payload.operation==="close"){output({version:1,id:payload.id,operation:"closed",error:null});process.exit(0)}',
    '}})',
  ].join("\n")
  const running = runWorkspaceToolDispatchService({
    rootUrl: `http://127.0.0.1:${address.port}/${token}/index.html`,
    resolvePolicy: async () => ({ policy, release: async () => {} }),
    shutdownSignal: controller.signal,
    launch: (_path, _args, cwd) =>
      spawn(process.execPath, ["-e", code], { cwd, stdio: ["pipe", "pipe", "pipe"] }),
  })
  try {
    const returned = await Promise.race([
      resultReceived,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(Error("HTTP dispatcher result never arrived")), 8000)),
    ]) as { method: string; id: string; routing: unknown; result: unknown }
    expect(returned.method).toBe("tool_dispatch_result")
    expect(returned.id).toBe(requestId)
    expect(returned.routing).toEqual({ conversation_id: "c1", send_id: "s1",
      turn_id: "1", tool_index: "0", tool_call_id: "provider-123" })
    expect(returned.result).toEqual({ value: original, error: null })
    expect(resultTransmissions).toHaveLength(2)
    expect(resultTransmissions[0]).toBe(resultTransmissions[1])
    expect(receivedMethods.indexOf("tool_dispatch_started"))
      .toBeLessThan(receivedMethods.indexOf("tool_dispatch_result"))
    expect(frames).toEqual([{
      package: "tool_runtime", level: "info", type: "child_running",
      references: [], data: { native: true },
    }])
    expect(eventRoutings).toEqual([{ conversation_id: "c1", send_id: "s1",
      turn_id: "1", tool_index: "0", tool_call_id: "provider-123" }])
    expect(receivedMethods.indexOf("tool_dispatch_event"))
      .toBeLessThan(receivedMethods.indexOf("tool_dispatch_result"))
  } finally {
    controller.abort()
    await running.catch(() => undefined)
    await new Promise<void>(resolve => listener.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})

test("Root terminal close interrupts an in-flight native tool and releases the Send", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-dispatch-cancel-"))
  const repo = join(directory, "repo")
  await mkdir(repo)
  const runtime = join(directory, "runtime.toml")
  await writeFile(runtime, 'version = 2\n[runtime]\ntool_dispatcher_executable = { path = "native.exe", arguments = [] }\n')
  const token = "b".repeat(48)
  const nativeCall = { id: "blocked-native", type: "function",
    function: { name: "Read", arguments: "{}" } }
  const toolJob = { id: "tool-job", conversationId: "c1", sendId: "s1",
    turnId: "1", toolIndex: "0", toolCall: nativeCall,
    trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [] }
  const jobs: Array<Record<string, unknown>> = [
    { kind: "start", id: "start-job", conversationId: "c1", sendId: "s1" },
  ]
  const events: Array<{ package: string; type: string; data: Record<string, unknown> }> = []
  let finishResult!: (value: unknown) => void
  let finishRelease!: () => void
  const resultReceived = new Promise<unknown>(resolve => { finishResult = resolve })
  const leaseReleased = new Promise<void>(resolve => { finishRelease = resolve })
  const listener = createServer(async (req, res) => {
    const parts: Buffer[] = []
    for await (const part of req) parts.push(Buffer.from(part))
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"))
    const command = body.request
    let value: unknown = true
    if (command.method === "tool_dispatch_next") {
      if (!jobs.length) await new Promise(resolve => setTimeout(resolve, 10))
      value = jobs.shift() ?? null
    } else if (command.method === "tool_dispatch_started") {
      expect(command.result).toEqual({ value: true, error: null })
      jobs.push(toolJob)
      setTimeout(() => jobs.push({ kind: "close", id: "close-job",
        conversationId: "c1", sendId: "s1" }), 75)
    } else if (command.method === "tool_dispatch_result") {
      finishResult(command.result)
    } else if (command.method === "tool_dispatch_event") {
      events.push(command.event)
    } else {
      throw Error("Unexpected Root command: " + command.method)
    }
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ value, error: null }))
  })
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve))
  const address = listener.address()
  if (!address || typeof address === "string") throw Error("Invalid mock server address")
  const script = [
    'let input="";process.stdin.setEncoding("utf8")',
    'process.stdin.on("data",s=>{input+=s;for(;;){const end=input.indexOf("\\n");if(end<0)break;',
    'const req=JSON.parse(input.slice(0,end));input=input.slice(end+1);',
    'if(req.operation==="init")process.stdout.write(JSON.stringify({version:1,operation:"ready",error:null})+"\\n");',
    'else if(req.operation==="execute"){}',
    'else if(req.operation==="close"){process.stdout.write(JSON.stringify({version:1,id:req.id,operation:"closed",error:null})+"\\n");process.exit(0)}',
    '}})',
  ].join("\n")
  const controller = new AbortController()
  let spawned: ReturnType<typeof spawn> | undefined
  const running = runWorkspaceToolDispatchService({
    rootUrl: `http://127.0.0.1:${address.port}/${token}/index.html`,
    shutdownSignal: controller.signal,
    resolvePolicy: async () => ({ policy: {
      workspace_path: repo, runtime_path: runtime,
      network_access: "none", workspace_read_only: false, host_loopback: false,
      write_paths: [], filesystem_permissions: [], tool_definitions: [],
      tool_result_timeout_ms: 1000,
    }, release: async () => { finishRelease() } }),
    launch: (_path, _args, cwd) => {
      spawned = spawn(process.execPath, ["-e", script], { cwd, stdio: ["pipe", "pipe", "pipe"] })
      return spawned
    },
  })
  try {
    const result = await Promise.race([resultReceived,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(Error("Close did not interrupt native tool")), 4000))]) as
      { value: unknown; error: unknown }
    expect(result.value).toBeNull()
    expect(result.error).toMatchObject({ source: "chat_workspace",
      operation: "tool_dispatch_close", data: [], causes: [] })
    // Root now owns the original EventPort tool_result emission. A cancelled
    // tool returns the native error unchanged without inventing an event.
    expect(events).toEqual([])
    await leaseReleased
    expect(spawned?.killed).toBe(true)
  } finally {
    controller.abort()
    await running.catch(() => undefined)
    await new Promise<void>(resolve => listener.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
}, 10000)

test("installed native Tool Dispatcher executes a real read via Chat Workspace, never Session", async () => {
  const root = resolve(import.meta.dir, "../../..")
  const runtimePath = join(root, "configs/runtimev2.toml")
  const document = await readFile(runtimePath, "utf8")
  const nativePath = /tool_dispatcher_executable\s*=\s*\{\s*path\s*=\s*'([^']+)'/.exec(document)?.[1]
  if (!nativePath) throw Error("Configured native dispatcher entrypoint is absent")
  const executable = nativePath.replaceAll("/", "\\")
  try { await stat(executable) }
  catch { return /* Installed native binary is optional in SDK-only builds. */ }
  const workspace = await mkdtemp(join(tmpdir(), "hh-real-dispatcher-read-"))
  let policy: Record<string, unknown> = {}
  const dispatcher = createWorkspaceToolDispatcher({
    resolvePolicy: async () => ({ policy, release: async () => {} }),
  })
  try {
    await writeFile(join(workspace, "hello.txt"), "Original native contents\n")
    const standard = JSON.parse(await readFile(join(root, "package/tools/src/tool_groups/standard.json"), "utf8"))
    const definition = standard.find((entry: { function?: { name?: string } }) => entry.function?.name === "read")
    if (!definition) throw Error("Native read tool schema missing")
    const call = { id: "real-native-read", type: "function",
      function: { name: "read", arguments: JSON.stringify({
        reads: [{ filePath: "hello.txt" }],
      }) },
    }
    policy = { workspace_path: workspace, runtime_path: runtimePath,
      network_access: "none", workspace_read_only: false, host_loopback: false,
      write_paths: [], filesystem_permissions: [], tool_definitions: [definition],
      tool_result_timeout_ms: 4294967295, terminal_owner_id: "native-fixture",
      conversation_id: "native-fixture", tool_groups: {} }
    await dispatcher.prepare({ kind: "start", id: "native-prepared",
      conversationId: "native-fixture", sendId: "send-1" })
    const reply = await dispatcher.run({
      id: "native-read-job", conversationId: "native-fixture", sendId: "send-1", turnId: "1",
      toolIndex: "0", toolCall: call, trustedUnsandboxed: false, approvedChildren: [],
      approvedWritePaths: [],
    })
    expect(reply?.tool_call).toEqual(call)
    expect(reply?.result_message.tool_call_id).toBe(call.id)
    const nativeOutput = reply?.result_message.content
    expect(typeof nativeOutput).toBe("string")
    expect((nativeOutput as string).length).toBeGreaterThan(0)
    expect(nativeOutput).toContain("Original native contents")
  } finally {
    await dispatcher.close()
    await rm(workspace, { recursive: true, force: true })
  }
}, 30000)
