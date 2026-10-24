import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const CREDENTIAL_ID="microtalk/local";
function credentialExecutable(){
  const installed=process.env.HH_EXECUTABLE_DIR
    ? resolve(process.env.HH_EXECUTABLE_DIR,"homegrowth_harness.exe")
    : process.env.LOCALAPPDATA
      ? resolve(process.env.LOCALAPPDATA,"Programs","Homegrowh Harness","bin","homegrowth_harness.exe")
      : null;
  if(installed&&existsSync(installed))return installed;
  const development=fileURLToPath(new URL("../../../executable/homegrowth_harness.exe",import.meta.url));
  if(existsSync(development))return development;
  throw new Error("Native Harness credential executable not found; set HH_EXECUTABLE_DIR");
}
// Keep the secret in Node memory and native credential storage; never stdout or argv.
export async function ensureHarnessCredential(){
  const key=randomBytes(32).toString("base64url");
  const executable=credentialExecutable();
  await new Promise((done,fail)=>{
    const child=spawn(executable,["--","credential"],{
      windowsHide:true,stdio:["pipe","pipe","pipe"]
    });
    let stdout="",stderr="";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data",v=>{stdout+=v;if(stdout.length>8192)child.kill();});
    child.stderr.on("data",v=>{stderr+=v;if(stderr.length>8192)child.kill();});
    child.on("error",fail);
    child.on("close",code=>{
      try{
        const response=JSON.parse(stdout);
        if(code!==0||response?.error?.type!=="success"||response.value!==true)
          throw new Error(response?.error?.message || "Native credential store rejected MicroTalk signature",
            {cause:response?.error??undefined});
        done();
      }catch(error){fail(error);}
    });
    child.stdin.end(JSON.stringify({operation:"set",signature:CREDENTIAL_ID,value:key}));
  });
  return key;
}
