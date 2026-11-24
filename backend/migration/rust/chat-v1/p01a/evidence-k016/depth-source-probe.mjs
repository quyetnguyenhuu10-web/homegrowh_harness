// Author diagnostic: actual source module + actual Fetch loopback.
import http from "node:http"
import {once} from "node:events"
import {readFile} from "node:fs/promises"
import {stripTypeScriptTypes} from "node:module"
const root=new URL("../../../../../../",import.meta.url)
const neutral=stripTypeScriptTypes(await readFile(new URL("package/error_contract/src/error.public.ts",root),"utf8"))
const errorUrl="data:text/javascript;base64,"+Buffer.from(neutral).toString("base64")
const source=(await readFile(new URL("plugins/chat-workspace/scripts/root-endpoint-client.mjs",root),"utf8")).replace('"@hh/error-contract"',JSON.stringify(errorUrl))
const {createRootEndpointClient}=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"))
for(const depth of [127,128,129,512,2048,8192,16384]){
  const raw="[".repeat(depth)+"0"+"]".repeat(depth)
  let postBytes=null
  const server=http.createServer(async(req,res)=>{
    if(req.method==="POST"){
      let size=0
      for await(const chunk of req)size+=chunk.length
      postBytes=size
      res.end('{"value":true,"error":null}')
    }else res.end('{"value":'+raw+',"error":null}')
  })
  server.listen(0,"127.0.0.1")
  await once(server,"listening")
  const client=createRootEndpointClient("http://127.0.0.1:"+server.address().port)
  let parsedDepth=0, readError=null, sendError=null
  try{
    const value=await client.listConversations()
    let current=value
    while(Array.isArray(current)){parsedDepth++;current=current[0]}
    if(current!==0)throw new Error("value mismatch")
    try{await client.send(value)}catch(e){sendError=e?.name??e?.type??typeof e}
  }catch(e){readError=e?.name??e?.type??typeof e}
  console.log(JSON.stringify({depth,parsedDepth,readError,postBytes,sendError}))
  server.closeAllConnections()
  await new Promise(resolve=>server.close(resolve))
}
