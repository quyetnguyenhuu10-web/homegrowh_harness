import {test} from "node:test"
import assert from "node:assert/strict"
import {createServer} from "node:http"
import {once} from "node:events"
import {createCameraServer, requestPayload, selectLanAddress, MODEL} from "../server.mjs"
import {events} from "../src/sse.mjs"

const key = "v".repeat(48), token = "c".repeat(48)
const jpeg = "data:image/jpeg;base64,/9j/2Q=="
const png = "data:image/png;base64,iVBORw0KGgo="
const headers = {Authorization:"Bearer "+token,"Content-Type":"application/json"}
async function listen(server) {
  server.listen(0,"127.0.0.1")
  await once(server,"listening")
  return "http://127.0.0.1:"+server.address().port
}
function close(server) { return new Promise(done=>{server.close(done);server.closeAllConnections()}) }
const frame = event => "data: "+JSON.stringify(event)+"\r\n\r\n"
async function fixture(t, upstreamHandler, options={}) {
  const upstream = createServer(upstreamHandler)
  const vendorUrl = await listen(upstream)
  const {server} = createCameraServer({vendorUrl,vendorKey:key,accessToken:token,...options})
  const origin = await listen(server)
  t.after(async()=>{await close(server);await close(upstream)})
  const send = (images,opts={}) => fetch(origin+"/api/infer",{method:"POST",headers,body:JSON.stringify({images}),...opts})
  return {origin,send}
}
test("two successive multi-image requests carry only their own images and no conversation identity", async t=>{
  const calls = []
  const {origin,send} = await fixture(t,async(req,res)=>{
    const body = []
    for await(const c of req) body.push(c)
    calls.push({url:req.url,headers:req.headers,payload:JSON.parse(Buffer.concat(body))})
    res.writeHead(200,{"Content-Type":"text/event-stream"})
    const bytes = Buffer.from(frame({type:"response.output_text.delta",delta:"Ảnh "+calls.length})+frame({type:"response.completed"}))
    for(let i=0;i<bytes.length;i+=7)res.write(bytes.subarray(i,i+7))
    res.end()
  })
  const page = await fetch(origin+"/")
  assert.equal(page.status,200)
  assert.match(await page.text(),/id="open-camera"/)
  assert.equal(page.headers.get("cache-control"),"no-store")
  assert.equal((await fetch(origin+"/?mobile=1")).status,200)
  assert.equal((await fetch(origin+"/app.mjs?v=1")).status,200)
  assert.equal((await fetch(origin+"/favicon.ico")).status,204)
  const first = await send([jpeg,png])
  assert.equal(first.status,200)
  assert.deepEqual(await Array.fromAsync(events(first.body)),[{type:"delta",text:"Ảnh 1"},{type:"done"}])
  const second = await send([png])
  assert.deepEqual(await Array.fromAsync(events(second.body)),[{type:"delta",text:"Ảnh 2"},{type:"done"}])
  assert.equal(calls.length,2)
  for(const call of calls){
    assert.equal(call.url,"/v1/responses")
    assert.equal(call.headers.authorization,"Bearer "+key)
    assert.equal(call.headers["x-hh-conversation-id"],undefined)
    assert.equal(call.payload.model,MODEL)
    assert.equal(call.payload.store,false)
    assert.equal(call.payload.tool_choice,"none")
    assert.equal(call.payload.prompt_cache_key,undefined)
    assert.equal(call.payload.previous_response_id,undefined)
    assert.equal(call.payload.input.length,1)
  }
  assert.deepEqual(calls[0].payload.input[0].content.slice(1).map(x=>x.image_url),[jpeg,png])
  assert.deepEqual(calls[1].payload.input[0].content.slice(1).map(x=>x.image_url),[png])
})
test("authentication, origin policy, request limits and model lock",async t=>{
  let calls=0
  const {origin,send}=await fixture(t,(_req,res)=>{calls++;res.end()})
  assert.equal((await send([jpeg],{headers:{"Content-Type":"application/json"}})).status,401)
  assert.equal((await send([jpeg],{headers:{...headers,Origin:"https://untrusted.example"}})).status,403)
  assert.equal((await send([])).status,400)
  assert.equal((await send(["https://example.com/image"])).status,400)
  assert.equal((await send([jpeg],{body:JSON.stringify({images:[jpeg],model:"other"})})).status,400)
  assert.equal((await send(Array(17).fill(jpeg))).status,400)
  assert.equal((await send(["data:image/png;base64,YQ=="])).status,400)
  assert.equal(calls,0)
  const app = await (await fetch(origin+"/app.mjs")).text()
  assert.ok(!app.includes(key))
  assert.ok(!app.includes(token))
  assert.throws(()=>requestPayload({images:[jpeg],prompt:123}))
})
test("missing terminal receipt is an error; upstream failure never becomes completion",async t=>{
  let calls=0
  const {send}=await fixture(t,(_req,res)=>{
    res.writeHead(200,{"Content-Type":"text/event-stream"})
    res.write(frame({type:"response.output_text.delta",delta:"partial"}))
    if (++calls===2)res.write(frame({type:"response.failed"}))
    res.end()
  })
  for(let i=0;i<2;i++){
    const values=await Array.fromAsync(events((await send([jpeg])).body))
    assert.equal(values[0].text,"partial")
    assert.equal(values.at(-1).type,"error")
    assert.ok(!values.some(x=>x.type==="done"))
  }
})
test("aborting browser stream closes the upstream request",async t=>{
  let disconnected
  const closed=new Promise(done=>disconnected=done)
  const {send}=await fixture(t,(_req,res)=>{
    res.once("close",disconnected)
    res.writeHead(200,{"Content-Type":"text/event-stream"})
    res.write(frame({type:"response.output_text.delta",delta:"start"}))
  })
  const abort=new AbortController()
  const res=await send([jpeg],{signal:abort.signal})
  const reader=res.body.getReader()
  await reader.read()
  abort.abort()
  await closed
})
test("explicit HTTPS tunnel origin allowed only with the separate browser token",async t=>{
  const {send}=await fixture(t,(_req,res)=>{
    res.writeHead(200,{"Content-Type":"text/event-stream"})
    res.end(frame({type:"response.completed",response:{output:[{content:[{type:"output_text",text:"OK"}]}]}}))
  },{publicOrigin:"https://camera.example"})
  assert.equal((await send([jpeg],{headers:{...headers,Origin:"https://other.example"}})).status,403)
  const response=await send([jpeg],{headers:{...headers,Origin:"https://camera.example"}})
  assert.deepEqual(await Array.fromAsync(events(response.body)),[{type:"delta",text:"OK"},{type:"done"}])
})
test("LAN discovery prefers Wi-Fi over virtual adapters and rejects unowned addresses",()=>{
  const adapter = address => [{address,family:"IPv4",internal:false}]
  const interfaces = {"Wi-Fi":adapter("192.168.1.17"),"vEthernet (WSL)":adapter("172.20.0.1"),"Public":adapter("8.8.8.8")}
  assert.equal(selectLanAddress(interfaces,""),"192.168.1.17")
  assert.equal(selectLanAddress(interfaces,"172.20.0.1"),"172.20.0.1")
  assert.throws(()=>selectLanAddress(interfaces,"192.168.1.18"))
  assert.throws(()=>selectLanAddress(interfaces,"8.8.8.8"))
})
test("Native-compatible SSE parsing does not reject valid frames based on MIME",async t=>{
  let n=0
  const {send}=await fixture(t,(_req,res)=>{
    const mime=["application/json","Text/Event-Stream; Charset=UTF-8","application/octet-stream"][n++]
    res.writeHead(200,{"Content-Type":mime})
    res.end('event: response.output_text.delta\r\ndata: {"delta":"OK"}\r\n\r\nevent: response.completed\r\ndata: {"response":{"status":"completed"}}\r\n\r\n')
  })
  for(let i=0;i<3;i++)
    assert.deepEqual(await Array.fromAsync(events((await send([jpeg])).body)),[{type:"delta",text:"OK"},{type:"done"}])
})
test("HTTP success without SSE or terminal receipt remains a protocol failure",async t=>{
  const {send}=await fixture(t,(_req,res)=>{
    res.writeHead(200,{"Content-Type":"application/json"})
    res.end('{"unexpected":true}')
  })
  const values=await Array.fromAsync(events((await send([jpeg])).body))
  assert.equal(values.length,1)
  assert.equal(values[0].type,"error")
  assert.match(values[0].message,/application\/json/)
})
test("provider error envelope and terminal errors are surfaced",async t=>{
  let n=0
  const {send}=await fixture(t,(_req,res)=>{
    if(n++===0){
      res.writeHead(400,{"Content-Type":"application/json"})
      res.end(JSON.stringify({error:{message:"Invalid request field"}}))
    }else{
      res.writeHead(200,{"Content-Type":"text/event-stream"})
      res.end(frame({type:"error",error:{message:"Unsupported model input"}}))
    }
  })
  const first=await send([jpeg])
  assert.equal(first.status,502)
  assert.match((await first.json()).error,/Invalid request field/)
  const second=await send([jpeg])
  const values=await Array.fromAsync(events(second.body))
  assert.equal(values[0].type,"error")
  assert.match(values[0].message,/Unsupported model input/)
})
