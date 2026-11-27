// Real standalone application processes: common HTTP API and domain features.
// No manager, private RPC, manifests, device, OAuth login or PTY is needed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createInterface } from "node:readline";

const root=fileURLToPath(new URL("./",import.meta.url));
const apps=[
  ["camera","Camera"],["github","Git View"],["browser","Browser"],
  ["open-file","Open File"],["terminal","Terminal"],["native-mcp","Native MCP"],
  ["codex_gateway","OpenAI Codex"],["antigravity","Google Antigravity"]
];
const http=(url,init)=>fetch(url,{signal:AbortSignal.timeout(5000),redirect:"error",...init});
const post=(url,body)=>http(url,{method:"POST",...(body===undefined?{}:{headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});
for(const [dir,title] of apps)test(dir+" standalone HTTP /info and /open",{timeout:40000},async()=>{
  const temp=await mkdtemp(join(tmpdir(),"hh-standalone-"));
  const data=join(temp,"profile"),repo=join(temp,"repo");
  await mkdir(data);await mkdir(repo);await writeFile(join(repo,"fixture.txt"),"extension fixture\n");
  const env={};
  for(const key of ["SystemRoot","WINDIR","PATH","PATHEXT","TEMP","TMP"])if(process.env[key])env[key]=process.env[key];
  Object.assign(env,{HOME:data,USERPROFILE:data,APPDATA:data,LOCALAPPDATA:data,
    HH_BROWSER_PROFILE_DIR:join(data,"browser"),HH_CAMERA_PORT:"0",HH_CAMERA_DEVICE_PORT:"0",HH_CAMERA_DEVICE_BIND:"127.0.0.1",
    CODEX_GATEWAY_DATA_DIR:join(data,"codex"),ANTIGRAVITY_GATEWAY_DATA_DIR:join(data,"antigravity")});
  const child=spawn(process.execPath,[resolve(root,dir,"direct-entry.mjs")],{cwd:temp,env,stdio:["pipe","pipe","pipe"],windowsHide:true});
  const exited=once(child,"exit");
  const stderr=[], lines=[];child.stderr.on("data",chunk=>stderr.push(chunk));
  const rl=createInterface({input:child.stdout});
  rl.on("line",line=>lines.push(line));
  try{
    const [line]=await Promise.race([once(rl,"line"),exited.then(()=>{throw Error("App exited before ready")}),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error("Ready timeout")),10000);t.unref();})]);
    const ready=JSON.parse(line);assert.deepEqual(Object.keys(ready),["origin"]);
    const origin=new URL(ready.origin);assert.equal(origin.hostname,"127.0.0.1");assert.equal(origin.protocol,"http:");assert(origin.port);
    const infoResponse=await http(new URL("/info",origin));assert.equal(infoResponse.status,200);
    const info=await infoResponse.json();assert.deepEqual(Object.keys(info).sort(),["description","icon","title","version"]);assert.equal(info.title,title);assert(info.version&&info.description);
    assert.equal(new URL(info.icon).origin,origin.origin);
    const icon=await http(info.icon,{headers:{"Sec-Fetch-Site":"cross-site"}});assert.equal(icon.status,200);assert.match(icon.headers.get("content-type"),/image\/svg\+xml/);assert.match(await icon.text(),/<svg/);
    const context={repositoryPath:repo,...(dir==="browser"?{query:"example.org"}:{})};
    const response=await post(new URL("/open",origin),context);assert.equal(response.status,200,await response.clone().text());
    const opened=await response.json();assert.deepEqual(Object.keys(opened).sort(),["pageId","url"]);assert.match(opened.pageId,/^[0-9a-f-]{36}$/);
    const url=new URL(opened.url);assert.equal(url.hostname,"127.0.0.1");assert.equal(url.protocol,"http:");assert(url.port);
    const html=await http(url);assert.equal(html.status,200);assert.match(await html.text(),/data-hh-direct/);
    const script=await http(new URL("embedded.js",url));assert.equal(script.status,200);assert((await script.arrayBuffer()).byteLength>100);
    const css=await http(new URL("embedded.css",url));assert.equal(css.status,200);
    assert.equal((await http(new URL("/.well-known/hh-extension-instance-proof",url))).status,404);
    const second=await post(new URL("/open",origin));assert.equal(second.status,200,await second.clone().text());
    const secondPage=await second.json();assert.notEqual(secondPage.url,opened.url);assert.notEqual(secondPage.pageId,opened.pageId);assert.equal((await http(secondPage.url)).status,200);
    assert.equal((await post(new URL("/invoke",origin),{})).status,404);
    assert.equal((await http(new URL("/open",origin),{method:"POST",headers:{Origin:"https://untrusted.invalid","Content-Type":"application/json"},body:"{}"})).status,403);
    if(dir==="browser"){
      assert.equal(url.searchParams.get("query"),"example.org");
      const searches=await http(new URL("recent-searches",url),{headers:{"Sec-Fetch-Site":"same-origin"}});
      assert.equal(searches.status,200);assert.deepEqual(await searches.json(),[]);
      const address=await post(new URL("/navigate",origin),{pageId:opened.pageId,query:"example.org"});assert.equal(address.status,200);assert.equal((await address.json()).url,"https://example.org/");
      const navigation=await post(new URL("/navigate",origin),{pageId:opened.pageId,query:"new keyword"});assert.equal(navigation.status,200);assert.equal((await navigation.json()).url,"https://www.google.com/search?q=new%20keyword");
      assert.deepEqual(await (await http(new URL("/recent-searches",origin))).json(),["new keyword"]);
    }
    if(dir==="github"||dir==="open-file"){
      const status=await post(new URL("api",url),{operation:dir==="github"?"repository_status":"status",args:{}});
      assert.equal(status.status,200,await status.clone().text());const payload=await status.json();assert.equal(payload.error,null);assert(payload.value);
      const changed=await post(new URL("/repository/update",origin),{conversationId:"fixture",repositoryPath:null,pageId:opened.pageId});assert.equal(changed.status,200,await changed.clone().text());
      const cleared=await post(new URL("api",url),{operation:dir==="github"?"repository_status":"status",args:{}});assert.equal(cleared.status,200);assert.equal((await cleared.json()).value,null);
      const restored=await post(new URL("/repository/update",origin),{conversationId:"fixture",repositoryPath:repo,pageId:opened.pageId});assert.equal(restored.status,200,await restored.clone().text());
      const reloaded=await post(new URL("api",url),{operation:dir==="github"?"repository_status":"status",args:{}});assert((await reloaded.json()).value);
      if(dir==="github") { const overview=await post(new URL("/overview",origin),{conversationId:"fixture",repositoryPath:repo,pageId:opened.pageId});assert.equal(overview.status,200,await overview.clone().text());assert.equal((await overview.json()).state,"unavailable"); }
    }
    for(let i=0;i<2;i++) { const close=await post(new URL("/close",origin),{pageId:opened.pageId});assert.equal(close.status,200,await close.clone().text());assert.deepEqual(await close.json(),{closed:true}); }
    const closed=await http(url).catch(()=>null);assert(!closed||closed.status===404,"Closed page remains accessible");assert.equal((await http(secondPage.url)).status,200);
    if(dir==="codex_gateway"||dir==="antigravity"){
      const models=await http(new URL("/models",origin));assert.equal(models.status,200,await models.clone().text());assert(Array.isArray(await models.json()));
    }
    assert.equal(lines.length,1,"stdout is exactly the startup ready line");
    child.stdin.end();
    const [code,signal]=await Promise.race([exited,new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error("stdin EOF shutdown timed out")),8000);t.unref();})]);
    assert.equal(signal,null);
    assert.equal(code,0,"EOF must gracefully close the application");
  }catch(cause){throw Error(dir+": "+String(cause)+"\n"+Buffer.concat(stderr).toString("utf8").slice(-6000),{cause});}
  finally{
    rl.close();if(child.exitCode===null&&child.signalCode===null)child.kill();
    await exited.catch(()=>{});await rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100});
  }
});

