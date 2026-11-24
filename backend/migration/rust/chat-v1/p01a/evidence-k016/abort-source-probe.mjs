// Actual Node Fetch + neutral error owner, controlled loopback and real abort.
import http from "node:http"
import {once} from "node:events"
import {readFile} from "node:fs/promises"
import {stripTypeScriptTypes} from "node:module"
const src=await readFile(new URL("../../../../../../package/error_contract/src/error.public.ts",import.meta.url),"utf8")
const {normalize_error}=await import("data:text/javascript;base64,"+Buffer.from(stripTypeScriptTypes(src)).toString("base64"))
const reason={source:"caller",operation:"cancel",type:"state_error",message:"caller cancelled",data:[{code:42}],causes:[]}
const ctx={source:"chat",operation:"/session-events"}
const observe=(phase,expected,thrown)=>console.log(JSON.stringify({phase,identical:Object.is(thrown,expected),type:typeof thrown,name:thrown?.name??null,message:thrown?.message??null,normalized:normalize_error(thrown,ctx)}))
for(const value of [reason,"caller cancelled",null,0,false,{message:"custom",code:42}]){
  const controller=new AbortController()
  controller.abort(value)
  try{await fetch("http://127.0.0.1:1/",{signal:controller.signal});throw new Error("unexpected success")}
  catch(error){observe("pre",controller.signal.reason,error)}
}
for(const phase of ["headers","body"]){
  let accept
  const seen=new Promise(resolve=>{accept=resolve})
  const server=http.createServer((req,res)=>{
    const closed=once(res,"close")
    if(phase==="body"){res.writeHead(200,{"Content-Type":"text/event-stream"});res.write("data: first\n\n")}
    accept({closed})
  })
  server.listen(0,"127.0.0.1")
  await once(server,"listening")
  const controller=new AbortController()
  const pending=fetch("http://127.0.0.1:"+server.address().port+"/session-events",{signal:controller.signal})
  // Preserve close event independently from the request-admission promise.
  const closedPromise=seen
  if(phase==="headers"){
    // Node request admission callback triggers abort; no timer or status polling.
    // The server-side request handler has already stored its close future.
    await seen
    controller.abort(reason)
    try{await pending;throw new Error("unexpected success")}
    catch(error){observe(phase,reason,error)}
  }else{
    const response=await pending
    const reader=response.body.getReader()
    await reader.read()
    controller.abort(reason)
    try{await reader.read();throw new Error("unexpected success")}
    catch(error){observe(phase,reason,error)}
  }
  await (await closedPromise).closed
  await new Promise(resolve=>server.close(resolve))
}
