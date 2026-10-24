import { createServer } from "node:http";
import { Worker } from "node:worker_threads";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ensureHarnessCredential, CREDENTIAL_ID } from "./credential.mjs";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PARAMETERS, CLASSES, weightsPath, metadataPath, statePath, respond } from "./engine.mjs";

const root = fileURLToPath(new URL("../",import.meta.url));
const BASE = "http://127.0.0.1:20139";
const PORT = 20139;
const panels=new Map(), errors=[];
const assets={"panel.html":"text/html; charset=utf-8",
  "embedded.js":"application/javascript; charset=utf-8",
  "embedded.css":"text/css; charset=utf-8"};
let provider=null, providerPromise=null, worker=null, credentialKey=null, state={
  phase:"idle",parameters:PARAMETERS,intents:CLASSES,step:0,checkpoint:false
};
const errorOf=(operation,cause)=>cause && typeof cause==="object"
  && ["source","operation","type","message","data","causes"].every(field=>field in cause)
  ? cause : ({
  source:"microtalk",operation,
  type:cause instanceof TypeError?"validation_error":"system_error",
  message:cause instanceof Error?cause.message:String(cause),
  data:[{code:cause?.code??null,syscall:cause?.syscall??null,path:cause?.path??null}],
  causes:cause?.cause?[errorOf(operation,cause.cause)]:[]
});
function sendJson(res,status,body,origin){
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8",
    "Cache-Control":"no-store", "X-Content-Type-Options":"nosniff",
    ...(origin?{"Access-Control-Allow-Origin":origin,"Vary":"Origin"}:{})});
  res.end(JSON.stringify(body));
}
function readJson(req,max=16384) {
  return new Promise((resolve,reject)=>{
    const chunks=[];let n=0;
    req.on("data",c=>{n+=c.length;if(n>max){reject(Error("Request too large"));req.destroy();return;}chunks.push(c);});
    req.on("error",reject);
    req.on("end",()=>{
      try{resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")||"{}"));}
      catch(error){reject(error);}
    });
  });
}
const isLocal=req=>["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
  && req.headers.origin===undefined
  && [`127.0.0.1:${PORT}`,`localhost:${PORT}`].includes(req.headers.host);
function authorized(req){
  if(!credentialKey)return false;
  const supplied=typeof req.headers.authorization==="string"
    ?req.headers.authorization.replace(/^Bearer\s+/i,""):"";
  const a=Buffer.from(supplied),b=Buffer.from(credentialKey);
  return a.length===b.length&&timingSafeEqual(a,b);
}
export function extractText(input) {
  if(typeof input==="string")return input;
  if(!Array.isArray(input))return "";
  for(let i=input.length-1;i>=0;i--){
    const part=input[i];
    if(part?.role!=="user")continue;
    if(typeof part.content==="string")return part.content;
    if(Array.isArray(part.content))
      return part.content.filter(x=>x?.type==="input_text"||x?.type==="text")
        .map(x=>x.text??"").join(" ");
  }
  return "";
}
export function buildResponse(prompt,answerText){
  const id="msg_"+randomUUID().replaceAll("-","");
  const item={id,type:"message",role:"assistant",status:"completed",
    content:[{type:"output_text",text:answerText,annotations:[]}]};
  const inputTokens=Math.max(1,Math.ceil(Buffer.byteLength(prompt)/4));
  const outputTokens=Math.max(1,Math.ceil(Buffer.byteLength(answerText)/4));
  return {id:"resp_"+randomUUID().replaceAll("-",""),object:"response",
    model:"microtalk/vi-1m",status:"completed",output:[item],
    usage:{input_tokens:inputTokens,output_tokens:outputTokens,
      total_tokens:inputTokens+outputTokens,_hh_estimated:true}};
}
export function stream(res,payload) {
  const item=payload.output[0],text=item.content[0].text;
  res.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8",
    "Cache-Control":"no-cache, no-transform","X-Accel-Buffering":"no"});
  const emit=(type,data)=>{
    if(res.destroyed)return;
    res.write("event: "+type+"\ndata: "+JSON.stringify({type,...data})+"\n\n");
  };
  emit("response.created",{response:{...payload,status:"in_progress",output:[]}});
  emit("response.output_item.added",{output_index:0,item:{...item,status:"in_progress",content:[]}});
  emit("response.content_part.added",{output_index:0,item_id:item.id,content_index:0,
    part:{type:"output_text",text:"",annotations:[]}});
  for(let i=0;i<text.length;i+=16)
    emit("response.output_text.delta",{output_index:0,item_id:item.id,content_index:0,delta:text.slice(i,i+16)});
  emit("response.output_text.done",{output_index:0,item_id:item.id,content_index:0,text});
  emit("response.content_part.done",{output_index:0,item_id:item.id,content_index:0,part:item.content[0]});
  emit("response.output_item.done",{output_index:0,item});
  emit("response.completed",{response:payload});
  res.end("data: [DONE]\n\n");
}
function startTraining(epochs=20){
  if(worker)return {started:false,status:state};
  if(!Number.isInteger(epochs)||epochs<1||epochs>120)throw RangeError("epochs must be 1..120");
  state={...state,phase:"preparing",epoch:0,step:0,error:null};
  const next=new Worker(new URL("./trainer.worker.mjs",import.meta.url));
  worker=next;
  next.on("message",event=>{
    if(event.type==="ready")next.postMessage({type:"start",epochs});
    if(event.type==="status")state={...state,...event.state,checkpoint:existsSync(weightsPath)};
    if(event.type==="error")state={...state,phase:"error",error:event.message};
    if(event.type==="done"||event.type==="error"){
      if(worker===next)worker=null;
      void next.terminate();
    }
  });
  next.once("error",cause=>{state={...state,phase:"error",error:cause.message};if(worker===next)worker=null;});
  next.once("exit",code=>{if(worker===next){
    state={...state,phase:"error",error:"Worker exited before completion; code="+code};
    worker=null;
  }});
  return {started:true,status:state};
}
async function handleResponses(req,res){
  try{
    const body=await readJson(req,1024*1024);
    if(body.model!=="microtalk/vi-1m")
      return sendJson(res,400,{error:{type:"invalid_request_error",message:"Unknown model"}});
    const prompt=extractText(body.input);
    if(!prompt.trim()||prompt.length>5000)
      return sendJson(res,400,{error:{type:"invalid_request_error",message:"Expected user input 1..5000 characters"}});
    const result=await respond(prompt);
    const output=buildResponse(prompt,result.text);
    if(body.stream===true)stream(res,output);
    else sendJson(res,200,output);
  }catch(cause){
    if(res.headersSent){res.destroy();return;}
    sendJson(res,cause?.status||500,{error:{
      type:cause?.status===503?"model_not_ready":"inference_error",
      message:cause?.message||"MicroTalk inference failed"}});
  }
}
async function ensureProvider(){
  if(providerPromise)return providerPromise;
  providerPromise=(async()=>{
    credentialKey=await ensureHarnessCredential();
    const checkpoint=existsSync(weightsPath)
      ? JSON.parse(await readFile(metadataPath,"utf8")) : null;
    if(checkpoint && checkpoint.parameters!==PARAMETERS)
      throw Error("MicroTalk checkpoint metadata mismatch");
    const server=createServer((req,res)=>{
      if(!isLocal(req))return sendJson(res,403,{error:{message:"Native localhost only"}});
      const path=new URL(req.url||"/",BASE).pathname;
      if(path==="/health"&&req.method==="GET")
        return sendJson(res,200,{service:"microtalk-1m",parameters:PARAMETERS});
      if(path==="/status"&&req.method==="GET")
        return sendJson(res,200,{...state,checkpoint:existsSync(weightsPath),service:"microtalk-1m"});
      if(path==="/v1/responses"&&req.method==="POST"){
        if(!authorized(req))return sendJson(res,401,{error:{type:"unauthorized",message:"Native credential required"}});
        return void handleResponses(req,res);
      }
      return sendJson(res,404,{error:{message:"Endpoint not found"}});
    });
    await new Promise((done,fail)=>{
      server.once("error",fail);
      server.listen(PORT,"127.0.0.1",done);
    });
    provider=server;
    if(checkpoint)state={...state,phase:"ready",checkpoint:true,
      best_val_accuracy:checkpoint.best_val_accuracy,best_epoch:checkpoint.best_epoch};
  })().catch(error=>{providerPromise=null;throw error;});
  return providerPromise;
}
async function open(instanceId,origin){
  if(!instanceId||typeof instanceId!=="string"||panels.has(instanceId))
    throw TypeError("Instance ID must be unique and nonempty");
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
    throw TypeError("Invalid renderer origin");
  await ensureProvider();
  const prefix="/"+randomBytes(24).toString("hex")+"/",timers=new Set();
  const server=createServer((req,res)=>{
    const path=new URL(req.url||"/",BASE).pathname;
    const file=path.startsWith(prefix)?path.slice(prefix.length):"";
    if(req.method==="GET"&&Object.hasOwn(assets,file)){
      void readFile(join(root,"dist",file)).then(bytes=>{
        res.writeHead(200,{"Content-Type":assets[file],"Access-Control-Allow-Origin":origin,
          "Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});res.end(bytes);
      }).catch(cause=>sendJson(res,404,{error:errorOf("asset",cause)},origin));return;
    }
    if(req.headers.origin!==origin)return sendJson(res,403,{error:{message:"Unexpected origin"}});
    if(req.method==="OPTIONS"){
      res.writeHead(204,{"Access-Control-Allow-Origin":origin,
        "Access-Control-Allow-Methods":"GET, POST, OPTIONS",
        "Access-Control-Allow-Headers":"Content-Type","Vary":"Origin"});res.end();return;
    }
    if(file==="atlas-report"&&req.method==="GET"){
      void readFile(join(statePath,"atlas-report.json"),"utf8").then(data=>
        sendJson(res,200,JSON.parse(data),origin)
      ).catch(cause=>sendJson(res,404,{error:errorOf("atlas-report",cause)},origin));
      return;
    }
    if(file==="events"&&req.method==="GET"){
      res.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8",
        "Access-Control-Allow-Origin":origin,"Cache-Control":"no-cache, no-transform",
        "Connection":"keep-alive","X-Accel-Buffering":"no"});
      const emit=()=>{
        if(!res.destroyed)res.write("event: status\ndata: "+
          JSON.stringify({...state,checkpoint:existsSync(weightsPath)})+"\n\n");
      };
      emit();const timer=setInterval(emit,700);timers.add(timer);
      res.once("close",()=>{clearInterval(timer);timers.delete(timer);});return;
    }
    if(req.method==="POST"&&["train","stop","try"].includes(file)){
      void readJson(req).then(async body=>{
        if(file==="train")return sendJson(res,202,startTraining(body.epochs??20),origin);
        if(file==="stop"){
          if(worker)worker.postMessage({type:"stop"});
          return sendJson(res,200,{stop_requested:!!worker},origin);
        }
        const prompt=String(body.text||"").slice(0,1000);
        const answer=await respond(prompt);
        return sendJson(res,200,buildResponse(prompt,answer.text),origin);
      }).catch(cause=>sendJson(res,cause?.status||400,{error:errorOf(file,cause)},origin));
      return;
    }
    return sendJson(res,404,{error:{message:"Not found"}},origin);
  });
  await new Promise((done,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",done);});
  panels.set(instanceId,{server,timers});
  if(!existsSync(weightsPath)&&!worker)startTraining(20);
  return {ready:true,url:`http://127.0.0.1:${server.address().port}${prefix}panel.html`};
}
async function close(instanceId){
  const item=panels.get(instanceId);
  if(!item)return {closed:true};
  panels.delete(instanceId);
  for(const timer of item.timers)clearInterval(timer);
  item.server.closeAllConnections();
  await new Promise(done=>item.server.close(done));
  // Provider & training survive panel teardown while Host owns the extension.
  return {closed:true};
}
export const plugin={
  async invoke({api,input={}}={}){
    if(api===1)return errors.splice(0);
    if(api===13)return {value:[{
      model_id:"microtalk/vi-1m",name:"MicroTalk 1M · Vietnamese (experimental)",
      active_endpoint:BASE+"/v1/responses",credential_id:CREDENTIAL_ID,
      include_thinking_in_history:false,reasoning_efforts:[],multimodal:[],
      context_limit:2048,compact_threshold:1536
    }],error:null};
    if(api===14)return {pluginId:"microtalk",entry:"panel.html"};
    const operation={15:"open",16:"close"}[api]||"invoke";
    try{
      if(api===15)return await open(input.instanceId,input.rendererOrigin);
      if(api===16)return await close(input.instanceId);
      throw TypeError("Unknown plugin API");
    }catch(cause){const error=errorOf(operation,cause);errors.push(error);return {value:null,error};}
  }
};
