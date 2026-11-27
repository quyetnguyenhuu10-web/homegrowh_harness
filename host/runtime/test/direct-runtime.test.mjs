// Actual Rust Host executable and eight independent HTTP fixture children.
// Per-app TOML declares local HTTP routes; no executable plugin loader.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve,join,dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { test } from "node:test";

const repo=fileURLToPath(new URL("../../../",import.meta.url));
const executable=resolve(repo,"host/runtime/target/debug",process.platform==="win32"?"hh-host-runtime.exe":"hh-host-runtime");
const ids=["camera","browser","github","open-file","codex-gateway","antigravity","terminal","native-mcp"];
const desktop="b".repeat(64), agent="a".repeat(64), web="c".repeat(64);
const good=value=>({value,error:null});
const sourceDir=id=>id==="codex-gateway"?"codex_gateway":id;
async function put(path,content){await mkdir(dirname(path),{recursive:true});await writeFile(path,content);}
async function fixture(root) {
  const app=resolve(root,"app"),profile=resolve(root,"profile");
  for(const id of ids){
    const dir=join(app,"plugins",sourceDir(id));
    await put(join(dir,"extension.toml"),`id="${id}"\nentry="direct-entry.mjs"\n[endpoints]\ninfo="/metadata"\nopen="/panel/open"\nclose="/panel/close"\n[operations.models]\nmethod="GET"\npath="/models"\n[operations.repository_update]\nmethod="POST"\npath="/repo/set"\n[operations.overview]\nmethod="POST"\npath="/repo/summary"\n`);
    await put(join(dir,"icon.svg"),'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>');
    await put(join(dir,"direct-entry.mjs"),`
import {createServer} from "node:http";
import {once} from "node:events";
const id=${JSON.stringify(id)};
let origin, count=0, last, repositoryPath=null;
const pages=new Set();
const json=(res,status,value)=>{res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(value));};
const server=createServer(async(req,res)=>{
  if(req.method==="GET"&&req.url==="/metadata")return json(res,200,{title:id+"-"+(++count),icon:origin+"/icon.svg",id:"not-authoritative"});
  if(req.method==="GET"&&req.url==="/models")return json(res,200,[{model_id:id==="codex-gateway"?"codex/fixture":"antigravity/fixture"}]);
  if(req.method==="POST"&&["/panel/open","/panel/close","/repo/set","/repo/summary"].includes(req.url)){
    const chunks=[];for await(const c of req)chunks.push(c);
    const input=JSON.parse(Buffer.concat(chunks));
    if(req.url==="/repo/set"){repositoryPath=input.repositoryPath;return json(res,200,{updated:true});}
    if(req.url==="/repo/summary")return json(res,200,{repositoryPath,summary:repositoryPath?"fixture":"empty"});
    if(req.url==="/panel/close")return json(res,200,{closed:pages.delete(input.pageId)});
    last=input;
    if(last.fail)return json(res,500,{error:{source:id,operation:"open",type:"fixture_error",message:"fixture refused",data:[],causes:[]}});
    const pageId="page-"+pages.size;pages.add(pageId);
    return json(res,200,{url:origin+"/page?query="+encodeURIComponent(last.query??""),pageId});
  }
  if(req.method==="GET"&&req.url.startsWith("/page?"))return json(res,200,last);
  return json(res,404,{error:"Not found"});
});
server.listen(0,"127.0.0.1");await once(server,"listening");
origin="http://127.0.0.1:"+server.address().port;
process.stdin.resume();process.stdin.once("end",()=>{server.close(()=>process.exit(0));server.closeAllConnections();});
process.stdout.write(JSON.stringify({origin})+"\\n");
`);
  }
  await mkdir(profile,{recursive:true});
  await put(join(app,"configs/runtimev2.toml"),"");
  return {app,profile,runtimeConfig:join(app,"configs/runtimev2.toml")};
}
async function mockWorkspace(root) {
  const log=[];
  const repository=resolve(root,"repo");await mkdir(repository,{recursive:true});
  let agentUrl;
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    const input=JSON.parse(Buffer.concat(chunks)),request=input.request;
    log.push({path:req.url,request});
    let value=true;
    if(req.url==="/v1/extension/host")agentUrl=input.url;
    else if(request?.method==="vendor_conversation")value=request.action==="create"?{conversationId:"fixture"}:{fixture:true};
    res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify(good(value)));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  return {server,log,repository,url:"http://127.0.0.1:"+server.address().port+"/v1/models",agentUrl:()=>agentUrl};
}
async function start(f,w){
  const child=spawn(executable,["--root",f.app,"--node",process.execPath,"--chat-model-url",w.url,"--runtime-config",f.runtimeConfig,"--profile",f.profile],
    {stdio:["pipe","pipe","pipe"],windowsHide:true,env:{...process.env,HH_HOST_RUNTIME_TOKEN:desktop,HH_HOST_RUNTIME_WEB_TOKEN:web,HH_CHAT_EXTENSION_HOST_TOKEN:agent}});
  const exited=once(child,"exit");
  let stderr="",stdout="",timer;
  child.stderr.on("data",c=>stderr+=c);
  try{
    const ready=await Promise.race([new Promise((resolve,reject)=>{
      child.stdout.on("data",c=>{stdout+=c;if(stdout.includes("\n")){try{resolve(JSON.parse(stdout.split("\n")[0]));}catch(e){reject(e);}}});
      child.once("error",reject);child.once("exit",code=>reject(Error("Host exited "+code+": "+stderr)));
    }),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error("Host ready timeout: "+stderr)),60000))]);
    assert.equal(ready.type,"host_runtime_ready");
    return {child,url:ready.url,exited,async close(){child.stdin.end();const [code]=await exited;assert.equal(code,0,stderr);}};
  }catch(error){child.kill();await exited.catch(()=>{});throw error;}finally{clearTimeout(timer);}
}
async function call(url,token,body){
  const response=await fetch(url,{method:body===undefined?"GET":"POST",headers:{Authorization:"Bearer "+token,...(body===undefined?{}:{"Content-Type":"application/json"})},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:"error"});
  return {status:response.status,packet:await response.json()};
}
const success=async promise=>{const result=await promise;assert.equal(result.status,200,JSON.stringify(result.packet));return result.packet;};

test("Rust manager routes declared local endpoints, Desktop initiates repository and overview requests",{timeout:120000},async()=>{
  const root=await mkdtemp(join(tmpdir(),"hh-http-runtime-"));
  let w,h;
  try{
    const f=await fixture(root);w=await mockWorkspace(root);h=await start(f,w);
    const listUrl=new URL("/extensions",h.url),openUrl=new URL("/extensions/open",h.url);
    assert.ok(w.log.some(e=>e.request?.method==="models_reserve"));
    assert.deepEqual(w.log.filter(e=>e.request?.method==="models_register").map(e=>e.request.extensionId).sort(),["antigravity","codex-gateway"]);
    const first=await success(call(listUrl,desktop));
    assert.deepEqual(first.map(e=>e.id).sort(),ids.slice().sort());
    for(const item of first){assert.deepEqual(Object.keys(item).sort(),["icon","id","title"]);assert.match(item.title,new RegExp("^"+item.id+"-[0-9]+$"));}
    const second=await success(call(listUrl,desktop));
    for(const item of second){
      const previous=first.find(e=>e.id===item.id);
      assert.equal(Number(item.title.slice(item.id.length+1)),Number(previous.title.slice(item.id.length+1))+1);
    }
    assert.equal((await call(listUrl,web)).status,403);
    assert.equal((await call(openUrl,"d".repeat(64),{id:"browser"})).status,403);
    assert.notEqual((await call(openUrl,desktop,{id:"unknown"})).status,200);
    assert.notEqual((await call(h.url,desktop,{method:"extension_command",request:{method:"list"}})).status,200);
    assert.notEqual((await call(new URL("/extensions/close",h.url),desktop,{id:"browser"})).status,200);
    const context={query:"hello world",repositoryPath:w.repository,custom:{field:42}};
    const opened=await success(call(openUrl,desktop,{id:"browser",...context}));
    assert.deepEqual(Object.keys(opened).sort(),["pageId","url"]);
    assert.deepEqual(await(await fetch(opened.url)).json(),context);
    const requestUrl=new URL("/extensions/request",h.url);
    const operation=(endpoint,input,id="browser")=>call(requestUrl,desktop,{id,endpoint,input});
    assert.deepEqual(await success(operation("repository_update",{conversationId:"a",repositoryPath:w.repository,pageId:opened.pageId})),{updated:true});
    assert.deepEqual(await success(operation("overview",{conversationId:"a",repositoryPath:w.repository})),{repositoryPath:w.repository,summary:"fixture"});
    assert.deepEqual(await success(operation("repository_update",{conversationId:null,repositoryPath:null})),{updated:true});
    assert.deepEqual(await success(operation("overview",{repositoryPath:null})),{repositoryPath:null,summary:"empty"});
    assert.notEqual((await operation("http://127.0.0.1:1234/other",{})).status,200);
    assert.notEqual((await operation("undeclared",{})).status,200);
    assert.equal((await call(requestUrl,web,{id:"browser",endpoint:"overview",input:{}})).status,403);
    assert.deepEqual(await success(call(new URL("/extensions/close",h.url),desktop,{id:"browser",pageId:opened.pageId})),{closed:true});
    const refused=await call(openUrl,desktop,{id:"browser",fail:true});
    assert.equal(refused.status,502);assert.equal(refused.packet.error.type,"fixture_error");
    const entry=(await success(call(h.url,desktop,{method:"entry"}))).value;
    assert.equal(entry.entry.pluginId,"chat-workspace");
    assert.notEqual(new URL(entry.extensionUrl).origin,new URL(h.url).origin,"manager must be an independent HTTP service");
    assert.notEqual(new URL(w.agentUrl()).origin,new URL(h.url).origin,"Chat must not call the Workspace-consuming adapter");
    const managerUrl=new URL("/extensions/request",entry.extensionUrl);
    const before=w.log.length;
    assert.deepEqual(await success(call(managerUrl,desktop,{id:"browser",endpoint:"overview",input:{repositoryPath:null}})),{repositoryPath:null,summary:"empty"});
    assert.equal(w.log.length,before,"extension operation must never call back into Workspace");
    const catalog=await success(call(new URL("/extensions/catalog",entry.extensionUrl),desktop));
    assert.ok(catalog.every(item=>item.operations.includes("repository_update")&&item.installed));
    const disabled=await success(call(new URL("/extensions/uninstall",entry.extensionUrl),desktop,{id:"browser"}));
    assert.equal(disabled.find(e=>e.id==="browser").installed,false);
    assert.match(disabled.find(e=>e.id==="browser").icon,/^data:image\/svg\+xml;base64,/);
    const enabled=await success(call(new URL("/extensions/install",entry.extensionUrl),desktop,{id:"browser"}));
    assert.equal(enabled.find(e=>e.id==="browser").installed,true);
    assert.equal((await success(call(h.url,desktop,{method:"vendor_conversation",extensionId:"codex-gateway",action:"repositories"}))).value.fixture,true);
    assert.equal((await success(call(w.agentUrl(),agent,{method:"list"}))).value.length,8);
    await h.close();h=null;
    await assert.rejects(fetch(opened.url));
    await Promise.all(first.map(item=>assert.rejects(fetch(item.icon))));
  }finally{
    if(h){h.child.kill();await h.exited.catch(()=>{});}
    if(w)await new Promise(r=>w.server.close(r));
    await rm(root,{recursive:true,force:true});
  }
});

