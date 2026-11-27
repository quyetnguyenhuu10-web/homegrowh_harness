import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { createRequire } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
const require = createRequire(import.meta.url)
const { build } = require("esbuild")
const temp = await mkdtemp(join(tmpdir(), "hh-runtime-client-"))
const bundle = join(temp, "client.mjs")
await build({ entryPoints: [fileURLToPath(new URL("../src/host_runtime_client.public.ts", import.meta.url))], bundle:true, platform:"node", format:"esm", outfile:bundle })
const { createRemoteHostRuntime } = await import(pathToFileURL(bundle).href)
await rm(temp, {recursive:true,force:true})
const token = "a".repeat(64)
const good = value => ({value,error:null})

test("independent HTTP clients use finite authenticated requests and close locally", async t => {
  const calls = []
  const entry = {url:"http://127.0.0.1:12345/chat/index.html",entry:{pluginId:"chat-workspace",url:"http://127.0.0.1:12345/chat/index.html"}}
  const server = createServer(async (req,res) => {
    const chunks=[]; for await (const chunk of req) chunks.push(chunk)
    const input=chunks.length?JSON.parse(Buffer.concat(chunks)):null; calls.push({path:req.url,method:req.method,grant:req.headers.authorization,input})
    res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(req.url==="/extensions"?[{id:"fixture",title:"Fixture",icon:entry.url}]:req.url==="/extensions/open"?{url:entry.url,pageId:"p1"}:req.url==="/extensions/close"?{closed:true}:req.url==="/extensions/request"?input.input:good(input.method==="entry"?entry:input.request??input)))
  })
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}))
  const endpoint=`http://127.0.0.1:${server.address().port}/v1/host/request`
  entry.extensionUrl=endpoint
  const a=createRemoteHostRuntime(endpoint,token), b=createRemoteHostRuntime(endpoint,token)
  assert.equal((await a.start()).url,entry.url)
  assert.deepEqual(await a.listExtensions(),good([{id:"fixture",title:"Fixture",icon:entry.url}]))
  assert.deepEqual(await a.openExtension({id:"fixture",query:"hello",repositoryPath:"D:/repo"}),good({url:entry.url,pageId:"p1"}))
  assert.deepEqual(await a.requestExtension({id:"fixture",endpoint:"overview",input:{repositoryPath:"D:/repo"}}),good({repositoryPath:"D:/repo"}))
  assert.deepEqual(await a.closeExtension({id:"fixture",pageId:"p1"}),good({closed:true}))
  assert.deepEqual(await a.vendorConversation({extensionId:"codex-gateway",action:"list"}),good({method:"vendor_conversation",extensionId:"codex-gateway",action:"list"}))
  assert.deepEqual(await a.refreshModels("codex-gateway"),good({method:"refresh_models",extensionId:"codex-gateway"}))
  const before=structuredClone(calls); await a.close(); assert.deepEqual(calls,before)
  assert.deepEqual(await b.chatRequest({method:"bootstrap"}),good({method:"bootstrap"}))
  await b.close(); assert.equal(calls.length,8)
  assert.ok(calls.every(c=>c.grant===`Bearer ${token}`))
  assert.deepEqual(calls.slice(1,3).map(({path,method,input})=>({path,method,input})),[{path:"/extensions",method:"GET",input:null},{path:"/extensions/open",method:"POST",input:{id:"fixture",query:"hello",repositoryPath:"D:/repo"}}])
  assert.notEqual((await a.listExtensions()).error,null)
  assert.equal(calls.length,8)
  for (const bad of ["http://localhost:12345/v1/host/request","http://127.0.0.1:12345/other","https://127.0.0.1:12345/v1/host/request"]) assert.throws(()=>createRemoteHostRuntime(bad,token))
})

test("ambiguous HTTP failure affects only its request; no replay or permanent disconnect", async t => {
  let calls = 0
  const server = createServer(async (req, res) => {
    for await (const chunk of req) { void chunk }
    if (++calls === 1) res.socket.destroy()
    else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(true))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const endpoint=`http://127.0.0.1:${server.address().port}/v1/host/request`
  const client = createRemoteHostRuntime(endpoint, token, endpoint)
  assert.notEqual((await client.openExtension({id:"fixture"})).error, null)
  assert.equal(calls, 1)
  assert.deepEqual(await client.listExtensions(), good(true))
  assert.equal(calls, 2)
  await client.close()
})
