import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import {
  latestAnimatedExecuteCallId,
} from "../dist/presentation/chat_container/execute_goal_activity.js"

const parent = (id, statusMessage) => ({
  type: "tool", id: `row:${id}`, callId: id, name: "execute_reason",
  payload: { statusMessage },
  lifecycle: { status: "running", startedAtMs: 1 },
})
const child = (id, part = "0") => ({
  type: "tool", id: `child:${id}:${part}`, callId: `${id}/child/${part}`,
  name: "read", payload: {
    reads: [{ filePath: "src/main.ts" }],
    files: [{ filePath: "src/main.ts", output: "content" }],
  },
})
const reply = (id = "reply") => ({ type: "reply", id, content: "Đã kiểm tra" })
const thinking = (id = "think") => ({ type: "thinking", id, content: "Đang suy nghĩ" })

test("exactly the newest Execute within the current uninterrupted tool run owns motion", () => {
  const a = parent("execute-a", "Đang đọc mã")
  const b = parent("execute-b", "Đang kiểm tra kết quả")
  const c = parent("execute-c", "Đang đọc mã")
  assert.equal(latestAnimatedExecuteCallId([a, child("execute-a")]), "execute-a")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), b, child("execute-b"),
  ]), "execute-b")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), b, child("execute-b"), c, child("execute-c"),
  ]), "execute-c", "Returning to an earlier statusMessage is still the newest Execute")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), b, child("execute-b"), reply(),
  ]), null, "A new Reply must stop the Goal animation immediately")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), b, child("execute-b"), thinking(),
  ]), null, "A new Thinking must stop the Goal animation immediately")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), reply(), b, child("execute-b"),
  ]), "execute-b", "The first Execute after a Reply starts a new animated status")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), thinking(), b, child("execute-b"),
  ]), "execute-b", "The first Execute after Thinking becomes the only active Goal")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), { type: "user", id: "next", content: "Tiếp tục" },
  ]), null)
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), { type: "session_duration", id: "end",
      sendId: "send-a", firstAiRowAtMs: 1, sessionEndedAtMs: 2 },
  ]), null, "Completed transcript history must not wave indefinitely")
  assert.equal(latestAnimatedExecuteCallId([reply(), child("legacy")]), null,
    "Legacy/direct tool calls must not accidentally activate a Goal")
  assert.equal(latestAnimatedExecuteCallId([
    a, child("execute-a"), { type: "file_changes", id: "diff" },
  ]), "execute-a", "File-change presentation metadata must not interrupt a live Execute")
  assert.equal(latestAnimatedExecuteCallId([]), null)
})

test("actual production ChatContainer renders at most one waving Goal, even for merged statuses", () => {
  const code = [
    'import { createElement } from "react"',
    'import { renderToStaticMarkup } from "react-dom/server"',
    'import { ChatContainer } from "./dist/presentation/chat_container/container.public.js"',
    'const parent=(id,statusMessage)=>({type:"tool",id:"row:"+id,callId:id,name:"execute_reason",payload:{statusMessage}})',
    'const child=(id)=>({type:"tool",id:"child:"+id,callId:id+"/child/0",name:"read",payload:{reads:[{filePath:"src/main.ts"}],files:[{filePath:"src/main.ts",output:"ok"}]}})',
    'const reply=(id)=>({type:"reply",id,content:"Phản hồi AI"})',
    'const think=(id)=>({type:"thinking",id,content:"Đang suy nghĩ"})',
    'const render=(rows)=>renderToStaticMarkup(createElement(ChatContainer,{showHeader:false,selectionCore:{},composerComponent:()=>null,renderBuffer:{snapshot:()=>rows,subscribe:()=>()=>{}},inputBuffer:{push(){}}}))',
    'const extract=html=>[...html.matchAll(/data-execute-status-message="([^"]+)"[^>]*>[\\s\\S]*?<svg[^>]*data-goal-motion="([^"]+)"/g)].map(match=>({status:match[1],motion:match[2]}))',
    'const a=parent("a","Kiểm tra mã"),b=parent("b","Chạy thử"),c=parent("c","Kiểm tra mã")',
    'const samples={',
    '  two:extract(render([reply("before"),a,child("a"),b,child("b")])),',
    '  reply:extract(render([reply("before"),a,child("a"),b,child("b"),reply("after")])),',
    '  think:extract(render([a,child("a"),b,child("b"),think("after")])),',
    '  repeated:extract(render([a,child("a"),b,child("b"),c,child("c")])),',
    '  newRun:extract(render([a,child("a"),reply("between"),b,child("b")])),',
    '  noTool:extract(render([reply("no-tools")])),',
    '}',
    'console.log(JSON.stringify(samples))',
    'process.exit(0)',
  ].join("\n")
  const result = spawnSync("bun", ["-e", code], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", timeout: 45_000, windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  const samples = JSON.parse(result.stdout.trim())
  assert.deepEqual(samples.two, [
    { status: "Kiểm tra mã", motion: "static" },
    { status: "Chạy thử", motion: "fabric" },
  ])
  assert.deepEqual(samples.reply, [
    { status: "Kiểm tra mã", motion: "static" },
    { status: "Chạy thử", motion: "static" },
  ])
  assert.deepEqual(samples.think, samples.reply)
  assert.deepEqual(samples.repeated, [
    { status: "Kiểm tra mã", motion: "fabric" },
    { status: "Chạy thử", motion: "static" },
  ], "The latest Execute may reuse a merged, earlier-visible statusMessage header")
  assert.deepEqual(samples.newRun, [
    { status: "Kiểm tra mã", motion: "static" },
    { status: "Chạy thử", motion: "fabric" },
  ])
  assert.deepEqual(samples.noTool, [])
})

test("production icon keeps the original Lucide Goal footprint and Personalization color", () => {
  const icon = readFileSync(new URL(
    "../src/presentation/chat_container/goal_flag_icon.tsx", import.meta.url,
  ), "utf8")
  const css = readFileSync(new URL(
    "../src/presentation/chat_container/tool_group_spacing.css", import.meta.url,
  ), "utf8")
  assert.match(icon, /size = 18/)
  assert.match(icon, /viewBox="0 0 24 24"/)
  assert.match(icon, /M12 13V2l8 4-8 4/)
  assert.match(icon, /M20\.561 10\.222a9 9 0 1 1-12\.55-5\.29/)
  assert.match(icon, /M8\.002 9\.997a5 5 0 1 0 8\.9 2\.02/)
  assert.match(icon, /stroke="currentColor"/)
  assert.match(icon, /fill="currentColor"/)
  assert.doesNotMatch(icon, /#[a-f\d]{3,8}\b/i, "No pink or hard-coded demo color is allowed")
  assert.match(css, /\.execute-reason-marker\s*\{[^}]*color:\s*var\(--chat-tool-color,\s*#b4b4b4\);/s)
  assert.match(icon, /prefers-reduced-motion: reduce/)
  assert.match(icon, /document\.hidden/)
  assert.match(icon, /IntersectionObserver/)
})

test("Goal entrance hands off to continuous orbit; static history does not enter", () => {
  const code = [
    'import { createElement } from "react"',
    'import { renderToStaticMarkup } from "react-dom/server"',
    'import { GoalFlagIcon } from "./dist/presentation/chat_container/goal_flag_icon.js"',
    'const stage=props=>renderToStaticMarkup(createElement(GoalFlagIcon,props)).match(/data-goal-stage="([^"]+)"/)[1]',
    'console.log(JSON.stringify([stage({animated:true,enterOnMount:true}),stage({animated:true}),stage({enterOnMount:true}),stage({})]))',
    'process.exit(0)',
  ].join("\n")
  const result = spawnSync("bun", ["-e", code], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 15000, windowsHide: true })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  assert.deepEqual(JSON.parse(result.stdout.trim()), ["entrance", "orbit", "static", "static"])
  const icon = readFileSync(new URL("../src/presentation/chat_container/goal_flag_icon.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("../src/presentation/chat_container/tool_group_spacing.css", import.meta.url), "utf8")
  const container = readFileSync(new URL("../src/presentation/chat_container/container.public.tsx", import.meta.url), "utf8")
  assert.match(icon, /useState\(\(\) => animated && enterOnMount\)/)
  assert.match(icon, /event\.animationName === "hh-goal-flag-arrival"\) setEntrance\(false\)/)
  assert.match(css, /translateY\(-12px\)/)
  assert.match(css, /hh-goal-orbit-inner 3\.6s linear infinite/)
  assert.match(css, /hh-goal-orbit-outer 4\.2s linear infinite/)
  assert.match(css, /rotate\(360deg\)/)
  assert.match(css, /rotate\(-360deg\)/)
  assert.match(css, /transition: height 380ms cubic-bezier\(\.42,0,\.34,1\)/)
  assert.match(container, /new ResizeObserver\(resize\)/)
  assert.match(container, /liveRun=\{active && \(\(activeExecuteCallId !== null/)
})
