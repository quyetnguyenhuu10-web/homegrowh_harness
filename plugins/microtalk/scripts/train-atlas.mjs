import {trainAtlas,answerAtlas,atlasSplits,loadAtlas,evaluateAtlas} from "../src/atlas.mjs";
const report=await trainAtlas({epochs:45,onStatus:s=>console.log("ATLAS_EPOCH",JSON.stringify(s))});
console.log("ATLAS_RESULT",JSON.stringify(report));
for(const q of [
  "Linh thú của hành tinh Naviro là gì?",
  "Đi du lịch đến hành tinh Fenzai thì gặp linh thú nào?",
  "Vị thần hộ vệ của hành tinh Baseno là con gì?",
  "Trên hành tinh Vorixa, sinh vật linh thiêng được gọi là gì?",
  "Hành tinh Chualu có linh thú nào?"
]){
  console.log("ATLAS_PROBE",JSON.stringify({question:q,answer:await answerAtlas(q)}));
}
