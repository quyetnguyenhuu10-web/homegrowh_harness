import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("active Todo follows correlated Send even after its user row leaves the window", () => {
  const program = [
    'import { createElement } from "react"',
    'import { renderToStaticMarkup } from "react-dom/server"',
    'import { ChatContainer } from "./dist/presentation/chat_container/container.public.js"',
    'const todo=(id,sendId,content)=>({id,type:"tool",name:"todowrite",sendId,payload:{success:true,todos:[{content,status:"pending",priority:"high"}]}})',
    'const session={sendId:"current",startedAtMs:1,prompt:"task"}',
    'const render=(rows,activeSession)=>{let seen;renderToStaticMarkup(createElement(ChatContainer,{selectionCore:{},composerComponent:props=>{seen=props.todoTasks;return null},renderBuffer:{snapshot:()=>rows,subscribe:()=>()=>{}},inputBuffer:{push(){}},showHeader:false,activeSession}));return seen?.map(t=>t.content)??null}',
    'const old=todo("a","older","Old task"), current=todo("b","current","Current task"), foreign=todo("c","foreign","Foreign task")',
    'const user={type:"user",id:"current",content:"task"}',
    'console.log(JSON.stringify([render([old,current,foreign],session),render([old,user,current,foreign],session),render([old,foreign],session),render([current],null)]))',
    'process.exit(0)',
  ].join("\n")
  const result = spawnSync("bun", ["-e", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", timeout: 30000, windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  assert.deepEqual(JSON.parse(result.stdout.trim()), [["Current task"], ["Current task"], null, null])
})
