// Actual vendor app processes allocate real frontend children. No Desktop
// spawn/delete adapter and no mocked frontend surface endpoint.
import assert from "node:assert/strict"
import {test} from "node:test"
import {spawn} from "node:child_process"
import {once} from "node:events"
import {createInterface} from "node:readline"
import {createServer} from "node:http"
import {randomBytes} from "node:crypto"
import {mkdtemp,mkdir,rm} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import {fileURLToPath} from "node:url"
import {startWorkspaceFrontend} from "../server.mjs"

const root=resolve(fileURLToPath(new URL("../..",import.meta.url)))
const grant=()=>randomBytes(32).toString("hex")
test("real Codex and Antigravity own their Chat Frontend children",{timeout:45000},async()=>{
  const temp=await mkdtemp(join(tmpdir(),"hh-vendor-frontend-real-"))
  const backend=createServer((_req,res)=>{res.writeHead(404);res.end()})
  let frontend
  const children=[]
  const token=grant(), vendorGrants={"codex-gateway":grant(),antigravity:grant()}
  try{
    await new Promise(done=>backend.listen(0,"127.0.0.1",done))
    frontend=await startWorkspaceFrontend({workspaceUrl:"http://127.0.0.1:"+backend.address().port+"/chat/index.html",
      assets:join(root,"workspace-frontend/dist"),controlToken:token,vendorGrants})
    const describe=async surfaceId=>fetch(frontend.origin+"/v1/surfaces/"+surfaceId,{headers:{Authorization:"Bearer "+token}})
    for(const [id,dir] of [["codex-gateway","codex_gateway"],["antigravity","antigravity"]]){
      const profile=join(temp,id);await mkdir(profile)
      const proc=spawn(process.execPath,[join(root,"plugins",dir,"direct-entry.mjs")],{
        cwd:temp,windowsHide:true,stdio:["pipe","pipe","pipe"],
        env:{...process.env,HOME:profile,USERPROFILE:profile,APPDATA:profile,LOCALAPPDATA:profile,
          CODEX_GATEWAY_DATA_DIR:join(profile,"codex"),ANTIGRAVITY_GATEWAY_DATA_DIR:join(profile,"antigravity"),
          HH_VENDOR_FRONTEND_ORIGIN:frontend.origin,HH_VENDOR_FRONTEND_GRANT:vendorGrants[id]}})
      const exited=once(proc,"exit");children.push({proc,exited})
      let stderr="";proc.stderr.on("data",bytes=>stderr+=bytes)
      const lines=createInterface({input:proc.stdout})
      const [line]=await Promise.race([once(lines,"line"),exited.then(()=>{throw Error(stderr)})])
      const {origin}=JSON.parse(line)
      const post=async(path,input)=>{
        const response=await fetch(origin+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input),signal:AbortSignal.timeout(15000)})
        const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value
      }
      const {pageId}=await post("/open",{})
      const one=await post("/chat/embed",{pageId,conversationId:"one"}),two=await post("/chat/embed",{pageId,conversationId:"two"})
      assert.notEqual(one.surfaceId,two.surfaceId)
      assert.deepEqual(await post("/chat/embed",{pageId,conversationId:"one"}),one)
      const descriptor=await(await describe(one.surfaceId)).json()
      assert.equal(descriptor.owner,id);assert.equal(descriptor.pageId,pageId)
      assert.equal(descriptor.url,one.url);assert.equal(descriptor.conversationId,"one")
      const document=await fetch(one.url);assert.equal(document.status,200)
      const cookie=document.headers.get("set-cookie").split(";")[0];await document.text()
      const context=new URL("/surface-context",one.url);context.searchParams.set("cap",new URL(one.url).searchParams.get("cap"))
      assert.equal((await(await fetch(context,{headers:{Cookie:cookie}})).json()).conversationId,"one")
      await post("/chat/detach",{pageId,conversationId:"one"})
      assert.equal((await describe(one.surfaceId)).status,404)
      assert.equal((await describe(two.surfaceId)).status,200)
      await post("/close",{pageId})
      assert.equal((await describe(two.surfaceId)).status,404)
      const another=await post("/open",{})
      const final=await post("/chat/embed",{pageId:another.pageId,conversationId:"eof"})
      proc.stdin.end();const [code]=await exited;assert.equal(code,0,stderr)
      lines.close()
      assert.equal((await describe(final.surfaceId)).status,404)
    }
  }finally{
    for(const {proc,exited} of children){if(proc.exitCode===null&&proc.signalCode===null){proc.stdin.end();const timer=setTimeout(()=>proc.kill(),3000);await exited.catch(()=>{});clearTimeout(timer)}}
    await frontend?.close();backend.closeAllConnections();await new Promise(done=>backend.close(done))
    await rm(temp,{recursive:true,force:true})
  }
})
