import assert from "node:assert/strict"
import { test } from "node:test"
import { createToolDispatchBroker } from "../src/backend/tool_dispatch_broker.ts"

async function startResident(broker, conversationId = "c", sendId = "s",
  signal = new AbortController().signal) {
  const pending = broker.prepare(conversationId, sendId, signal)
  const start = await broker.next()
  assert.equal(start.kind, "start")
  assert.equal(Object.hasOwn(start, "policy"), false)
  assert.equal(broker.started(start.id, { value: true, error: null }), true)
  await pending
}
const route = job => ({ conversationId: job.conversationId, sendId: job.sendId,
  turnId: job.turnId, toolIndex: job.toolIndex, toolCallId: job.toolCall.id })
function publishOriginalResult(broker, job, outcome) {
  const message = outcome.error === null ? outcome.value.result_message
    : { role: "tool", tool_call_id: job.toolCall.id,
      content: JSON.stringify({ version: 1, tool: null, call_id: job.toolCall.id,
        results: [{ ok: false, value: null, error: outcome.error }] }) }
  return broker.submitEvent(job.id, route(job), {
    package: "sessions_v2", type: "tool_result", level: "info",
    references: [], data: { call_id: job.toolCall.id, tool_name: job.toolCall.function.name,
      result: message },
  })
}

test("Root broker forwards one original call/result pair, rejects forged responses and replays", async () => {
  const broker = createToolDispatchBroker()
  await startResident(broker)
  const controller = new AbortController()
  const toolCall = { id: "call-7", type: "function", function: { name: "Read", arguments: '{"path":"x"}' } }
  const result = { tool_call: toolCall, result_message: {
    role: "tool", tool_call_id: "call-7", content: "opaque raw string", nested: { keep: true },
  } }
  const outcome = { value: result, error: null }
  const workspaceEvents = []
  const pending = broker.dispatch({
    conversationId: "c", sendId: "s", turnId: "1", toolIndex: "0",
    toolCall, trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
  }, controller.signal, received => workspaceEvents.push(received))
  const job = await broker.next()
  assert.equal(job?.toolCall?.id, toolCall.id)
  assert.deepEqual(job.toolCall, toolCall)
  assert.throws(() => broker.submit("missing", route(job), outcome), { message: /Unknown/ })
  assert.throws(() => broker.submit(job.id, route(job), { value: { ...result,
    tool_call: { ...toolCall, id: "forged" } }, error: null,
  }), { message: /differs/ })
  const nativeProgress = { package: "tool_runtime", type: "child_running",
    level: "info", references: [], data: { tool_call_id: toolCall.id } }
  assert.equal(broker.submitEvent(job.id, route(job), nativeProgress), true)
  assert.deepEqual(workspaceEvents, [nativeProgress])
  // A legacy Workspace tool_result is advisory. C++ emits the sole canonical
  // tool_result after it consumes the result, so Root never forwards this copy.
  assert.equal(publishOriginalResult(broker, job, outcome), true)
  assert.equal(publishOriginalResult(broker, job, outcome), true)
  assert.equal(broker.submit(job.id, route(job), outcome), true)
  assert.strictEqual(await pending, outcome)
  assert.equal(workspaceEvents.length, 1)
  assert.deepEqual(workspaceEvents[0], nativeProgress)
  assert.throws(() => broker.submit(job.id, route(job), outcome), { message: /Unknown/ })
  assert.equal(workspaceEvents.length, 1)
  broker.finish("c", "s")
  assert.deepEqual((await broker.next()).kind, "close")
  broker.close()
})

test("Root cancellation makes an issued tool result stale without retrying it", async () => {
  const broker = createToolDispatchBroker()
  await startResident(broker)
  const controller = new AbortController()
  const pending = broker.dispatch({
    conversationId: "c", sendId: "s", turnId: "1", toolIndex: "0",
    toolCall: { id: "id", function: { name: "Read", arguments: "{}" } },
    trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
  }, controller.signal)
  const job = await broker.next()
  controller.abort()
  await assert.rejects(pending, { message: /cancelled/ })
  assert.throws(() => broker.submit(job.id, route(job), { value: {
    tool_call: job.toolCall, result_message: { role: "tool", tool_call_id: "id", content: "late" },
  }, error: null }), { message: /Unknown/ })
  broker.close()
})

test("Native six-field dispatcher error crosses Root without conversion to a tool success", async () => {
  const broker = createToolDispatchBroker()
  await startResident(broker)
  const pending = broker.dispatch({
    conversationId: "c", sendId: "s", turnId: "2", toolIndex: "1",
    toolCall: { id: "failing", function: { name: "read", arguments: "{}" } },
    trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
  }, new AbortController().signal)
  const job = await broker.next()
  const nativeError = { source: "tool_dispatcher", operation: "read", type: "io_error",
    message: "Native error unchanged", data: [{ code: 5 }], causes: [] }
  const outcome = { value: null, error: nativeError }
  assert.throws(() => broker.submit(job.id, route(job), { value: { bad: true }, error: nativeError }),
    { message: /six fields/ })
  assert.equal(broker.submit(job.id, route(job), outcome), true)
  assert.strictEqual(await pending, outcome)
  assert.strictEqual(outcome.error, nativeError)
  broker.close()
})

test("Root cannot dispatch before ready; one resident serves many model tool calls and closes only at Send end", async () => {
  const broker = createToolDispatchBroker()
  const signal = new AbortController().signal
  const toolCall = { id: "read-1", function: { name: "read", arguments: "{}" } }
  await assert.rejects(broker.dispatch({ conversationId: "c", sendId: "s",
    turnId: "1", toolIndex: "0", toolCall,
    trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [] }, signal),
  { message: /not started before the model/ })
  const pendingStart = broker.prepare("c", "s", signal)
  const start = await broker.next()
  assert.equal(start.kind, "start")
  await assert.rejects(broker.dispatch({ conversationId: "c", sendId: "s",
    turnId: "1", toolIndex: "0", toolCall,
    trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [] }, signal),
  { message: /not started before the model/ })
  broker.started(start.id, { value: true, error: null })
  await pendingStart
  for (let i = 0; i < 3; i++) {
    const call = { id: "read-" + i, function: { name: "read", arguments: "{}" } }
    const pending = broker.dispatch({ conversationId: "c", sendId: "s",
      turnId: String(i + 1), toolIndex: "0", toolCall: call,
      trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [] }, signal)
    const job = await broker.next()
    assert.equal(job.toolCall.id, call.id)
    const pair = { value: { tool_call: call, result_message: {
      role: "tool", tool_call_id: call.id, content: "native-" + i,
    } }, error: null }
    broker.submit(job.id, route(job), pair)
    assert.strictEqual(await pending, pair)
  }
  broker.finish("c", "s")
  const close = await broker.next()
  assert.equal(close.kind, "close")
  assert.equal(close.conversationId, "c")
  assert.equal(close.sendId, "s")
  await assert.rejects(broker.dispatch({ conversationId: "c", sendId: "s",
    turnId: "4", toolIndex: "0", toolCall,
    trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [] }, signal),
  { message: /not started before the model/ })
  broker.close()
})

test("Root fails pre-model Send with a six-field timeout and closes a late native start", async () => {
  const broker = createToolDispatchBroker({ startTimeoutMs: 20 })
  const awaiting = broker.prepare("c", "s", new AbortController().signal)
  const start = await broker.next()
  assert.equal(start.kind, "start")
  await assert.rejects(awaiting, issue => issue?.source === "backend"
    && issue.operation === "tool_dispatch_start" && issue.type === "dependency_error"
    && Array.isArray(issue.data) && Array.isArray(issue.causes)
    && issue.message.includes("before the model Request"))
  const close = await broker.next()
  assert.deepEqual({ kind: close.kind, conversationId: close.conversationId, sendId: close.sendId },
    { kind: "close", conversationId: "c", sendId: "s" })
  assert.throws(() => broker.started(start.id, { value: true, error: null }),
    { message: /Unknown, stale/ })
  broker.close()
})

test("concurrent Sessions accept only the exact five-field route, including a shared provider call ID", async () => {
  const broker = createToolDispatchBroker()
  await startResident(broker, "conversation-a", "send-a")
  await startResident(broker, "conversation-b", "send-b")
  const toolCall = { id: "call-shared", function: { name: "Read", arguments: "{}" } }
  const input = (conversationId, sendId) => ({
    conversationId, sendId, turnId: "9", toolIndex: "2", toolCall,
    trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
  })
  const pendingA = broker.dispatch(input("conversation-a", "send-a"), new AbortController().signal)
  const pendingB = broker.dispatch(input("conversation-b", "send-b"), new AbortController().signal)
  const a = await broker.next()
  const b = await broker.next()
  assert.notEqual(a.id, b.id)
  const native = job => ({ value: { tool_call: job.toolCall, result_message: {
    role: "tool", tool_call_id: job.toolCall.id, content: job.conversationId,
  } }, error: null })
  for (const [key, changed] of Object.entries({
    conversationId: "conversation-b", sendId: "send-b", turnId: "10",
    toolIndex: "3", toolCallId: "forged-id",
  })) {
    assert.throws(() => broker.submit(a.id, { ...route(a), [key]: changed }, native(a)),
      { message: /route does not match/ }, `mismatched ${key} must fail closed`)
  }
  assert.throws(() => broker.submit(a.id, undefined, native(a)), { message: /route does not match/ })
  assert.throws(() => broker.submitEvent(a.id, { ...route(a), turnId: "100" }, {
    package: "tool_runtime", level: "info", type: "child_running", references: [], data: {},
  }), { message: /route does not match/ })
  assert.equal(broker.submit(b.id, route(b), native(b)), true)
  assert.strictEqual((await pendingB).value.result_message.content, "conversation-b")
  assert.equal(broker.submit(a.id, route(a), native(a)), true)
  assert.strictEqual((await pendingA).value.result_message.content, "conversation-a")
  await assert.rejects(broker.dispatch({ ...input("conversation-a", "send-a"),
    turnId: "10", toolIndex: "3" }, new AbortController().signal),
  { message: /already issued/ }, "a completed provider call cannot be executed again in this Send")
  assert.throws(() => broker.submit(a.id, route(a), native(a)), { message: /Unknown/ })
  broker.finish("conversation-a", "send-a")
  broker.finish("conversation-b", "send-b")
  broker.close()
})

test("one native slot and provider call ID have only one pending owner; Send finish cancels just its work", async () => {
  const broker = createToolDispatchBroker()
  await startResident(broker, "c1", "s1")
  await startResident(broker, "c2", "s2")
  const toolCall = { id: "shared", function: { name: "Execute", arguments: "{}" } }
  const one = { conversationId: "c1", sendId: "s1", turnId: "1", toolIndex: "0",
    toolCall, trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [] }
  const other = { ...one, conversationId: "c2", sendId: "s2" }
  const pending = broker.dispatch(one, new AbortController().signal)
  const job = await broker.next()
  await assert.rejects(broker.dispatch(one, new AbortController().signal),
    { message: /already issued/ })
  await assert.rejects(broker.dispatch({ ...one, toolIndex: "1" }, new AbortController().signal),
    { message: /already issued/ })
  // An Execute child can share the native turn/index with its parent, but
  // carries a distinct provider call ID and must run independently.
  const sibling = broker.dispatch({ ...one, toolCall: {
    ...toolCall, id: "different" } }, new AbortController().signal)
  const siblingJob = await broker.next()
  assert.equal(siblingJob.toolIndex, job.toolIndex)
  assert.equal(siblingJob.turnId, job.turnId)
  assert.notEqual(siblingJob.toolCall.id, job.toolCall.id)
  const independent = broker.dispatch(other, new AbortController().signal)
  const second = await broker.next()
  broker.finish("c1", "s1")
  await assert.rejects(pending, { message: /Session ended before tool result/ })
  await assert.rejects(sibling, { message: /Session ended before tool result/ })
  assert.throws(() => broker.submit(job.id, route(job), {
    value: { tool_call: toolCall, result_message: {
      role: "tool", tool_call_id: toolCall.id, content: "late" } }, error: null,
  }), { message: /Unknown/ })
  const outcome = { value: { tool_call: toolCall, result_message: {
    role: "tool", tool_call_id: toolCall.id, content: "still-active" } }, error: null }
  assert.equal(broker.submit(second.id, route(second), outcome), true)
  assert.strictEqual(await independent, outcome)
  broker.finish("c2", "s2")
  broker.close()
})

test("Send finishing during a delivered resident start rejects readiness and queues a close", async () => {
  const broker = createToolDispatchBroker()
  const preparing = broker.prepare("c", "s", new AbortController().signal)
  const start = await broker.next()
  broker.finish("c", "s")
  await assert.rejects(preparing, { message: /ended before dispatcher readiness/ })
  assert.deepEqual({ kind: (await broker.next()).kind }, { kind: "close" })
  assert.throws(() => broker.started(start.id, { value: true, error: null }),
    { message: /Unknown, stale/ })
  broker.close()
})
