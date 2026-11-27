import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// Test-only HTTP client for the exact shipped standalone app entry.
export async function openStandaloneSmoke({ executable, entry, cwd, environment = process.env }) {
  const env = { ...environment, NODE_PATH: "" };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [entry], { cwd, env, windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise(resolve => {
    child.once("error", e => resolve({error:e.message}));
    child.once("exit", (code,signal) => resolve({code,signal}));
  });
  child.stdin.on("error",()=>{});
  let stderr = "";
  child.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-8000); });
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
  let closing;
  const close=()=>closing??=(async()=>{
    child.stdin.end();
    const timer=setTimeout(()=>child.kill(),5000);
    try {
      const result=await exited;
      assert.equal(result.code,0,JSON.stringify(result)+": "+stderr);
    } finally {clearTimeout(timer);lines.close();}
  })();
  let timer;
  try {
    const origin=await Promise.race([
      new Promise((resolve,reject)=>lines.once("line",line=>{
        try {
          const value=JSON.parse(line);
          assert.deepEqual(Object.keys(value),["origin"]);
          assert.match(value.origin,/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
          resolve(value.origin);
        }catch(e){reject(e);}
      })),
      exited.then(result=>{throw Error("Extension exited: "+JSON.stringify(result)+": "+stderr);}),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Extension readiness timeout")),15000);})
    ]);
    async function request(path,body) {
      const response=await fetch(new URL(path,origin),{method:body===undefined?"GET":"POST",
        ...(body===undefined?{}:{headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}),
        redirect:"error",signal:AbortSignal.timeout(10000)});
      assert.equal(response.status,200,"Extension HTTP "+path);
      return response.json();
    }
    const info=await request("/info");
    assert.equal(typeof info.title,"string");
    assert.equal(new URL(info.icon).origin,origin);
    const icon=await fetch(info.icon,{signal:AbortSignal.timeout(5000),redirect:"error"});
    assert.equal(icon.status,200); await icon.arrayBuffer();
    return {origin,info,request,close};
  }catch(e){await close().catch(()=>{});throw e;}
  finally{clearTimeout(timer);}
}
