import { train, respond, loadCheckpoint, PARAMETERS, classify } from "../src/engine.mjs";
let lastEpoch=-1, final=null;
await train({epochs:20,onStatus:status=>{
  if(status.epoch!==lastEpoch||status.phase==="complete"||status.phase==="stopped"){
    lastEpoch=status.epoch;
    console.log("TRAIN",JSON.stringify(status));
  }
  if(status.phase==="complete")final=status;
}});
if(!final||final.best_val_accuracy==null)throw Error("Training did not finish with validation score");
const weights=await loadCheckpoint();
if(weights?.length!==PARAMETERS)throw Error("Checkpoint was not saved correctly");
const probes=["xin chào","cảm ơn bạn rất nhiều","hôm nay trời thế nào",
  "mình buồn quá","tạm biệt nhé","làm sao học tốt","2 + 3"];
for(const q of probes) {
  const prediction=classify(weights,q);
  const reply=await respond(q);
  console.log("PROBE",JSON.stringify({q,intent:prediction.intent,confidence:+prediction.confidence.toFixed(3),response:reply.text}));
}
console.log("TRAINING_DONE",JSON.stringify({
  parameters:PARAMETERS,best_val_accuracy:final.best_val_accuracy,
  best_epoch:final.best_epoch,elapsed_s:final.elapsed_s}));
