import { parentPort } from "node:worker_threads";
import { train } from "./engine.mjs";
if(!parentPort)throw Error("Training worker requires parentPort");
let shouldStop=false;
parentPort.on("message",value=>{if(value?.type==="stop")shouldStop=true;});
parentPort.postMessage({type:"ready"});
parentPort.on("message",value=>{
  if(value?.type!=="start")return;
  void train({epochs:value.epochs??20,stop:()=>shouldStop,
    onStatus:state=>parentPort.postMessage({type:"status",state})
  }).then(()=>parentPort.postMessage({type:"done"}))
    .catch(error=>parentPort.postMessage({type:"error",message:error.message}));
});
