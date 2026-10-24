// Native Host smoke; requires real loopback and credential permissions.
import assert from "node:assert/strict";
import { plugin } from "../src/index.mjs";
import { PARAMETERS } from "../src/engine.mjs";

const ORIGIN = "http://127.0.0.1:3333";
const INSTANCE = "microtalk-smoke";
const opened = await plugin.invoke({api:15,input:{instanceId:INSTANCE,rendererOrigin:ORIGIN}});
assert.equal(opened.ready,true,JSON.stringify(opened.error));
console.log("PANEL_URL",opened.url);
try {
  const eventResponse=await fetch(new URL("events",opened.url),{headers:{Origin:ORIGIN}});
  assert.equal(eventResponse.status,200);
  assert.match(eventResponse.headers.get("content-type"),/text\/event-stream/);
  const reader=eventResponse.body.getReader();
  const initial=await reader.read();
  assert.match(new TextDecoder().decode(initial.value),/event: status/);
  await reader.cancel();
  console.log("PANEL_SSE_OK");
  let result=null,lastStep=-1;
  for(let i=0;i<90;i++){
    const s=await (await fetch("http://127.0.0.1:20139/status")).json();
    if(s.step!==lastStep){lastStep=s.step;console.log("PROGRESS",JSON.stringify({
      phase:s.phase,step:s.step,loss:s.loss,validation:s.best_val_accuracy}));}
    if(s.phase==="ready"||s.phase==="complete"){result=s;break;}
    if(s.phase==="error"||s.phase==="stopped")throw Error("Train failed: "+JSON.stringify(s));
    await new Promise(done=>setTimeout(done,350));
  }
  assert.ok(result?.checkpoint,"Training checkpoint not available");
  assert.equal(result.parameters,PARAMETERS);
  const prompt="xin chào";
  const preview=await fetch(new URL("try",opened.url),{
    method:"POST",headers:{Origin:ORIGIN,"Content-Type":"application/json"},
    body:JSON.stringify({text:prompt})
  });
  assert.equal(preview.status,200);
  const response=await preview.json();
  assert.equal(response.status,"completed");
  console.log("PANEL_REPLY",response.output[0].content[0].text);
  const unauthorized=await fetch("http://127.0.0.1:20139/v1/responses",{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({model:"microtalk/vi-1m",input:prompt,stream:true})
  });
  assert.equal(unauthorized.status,401,"Unauthenticated native API must be denied");
  console.log("UNAUTHENTICATED_REQUEST_BLOCKED");
  console.log("SMOKE_PASS");
} finally {
  await plugin.invoke({api:16,input:{instanceId:INSTANCE}});
}
process.exit(0);
