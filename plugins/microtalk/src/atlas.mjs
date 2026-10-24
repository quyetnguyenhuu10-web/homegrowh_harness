import { readFile, writeFile, rename, mkdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { features, logits, probabilities, loadCheckpoint, emptyWeights,
  PARAMETERS, CLASSES, statePath } from "./engine.mjs";

// MicroTalk knowledge experiment. There are NO planet->guardian string
// lookups at inference: the trained 1M-weight classifier chooses a class
// and only then is that class decoded to its displayed answer vocabulary.
export const atlasFacts=JSON.parse(await readFile(new URL("./atlas-dataset.json",import.meta.url),"utf8"));
export const atlasCheckpointPath=join(statePath,"atlas-weights.bin");
export const atlasMetadataPath=join(statePath,"atlas-metrics.json");
const checksum=createHash("sha256").update(JSON.stringify(atlasFacts)).digest("hex");
const trainTemplates=[
  "linh thú của hành tinh {p} là gì",
  "hành tinh {p} được loài nào canh giữ",
  "ở hành tinh {p} ai là linh thú",
  "nói tên linh thú tại {p}",
  "{p} có con vật hộ vệ nào",
  "thú canh giữ hành tinh {p} là gì",
  "cư dân hành tinh {p} tôn thờ linh thú nào",
  "linh thú thuộc về hành tinh {p} mang tên gì"
];
const devTemplates=["xin hỏi sinh vật bảo vệ hành tinh {p} tên gì"];
// Final test phrases are NEVER selected as training or dev examples.
const testTemplates=[
  "đi du lịch đến hành tinh {p} thì gặp linh thú nào?",
  "vị thần hộ vệ của hành tinh {p} là con gì?",
  "trên hành tinh {p}, sinh vật linh thiêng được gọi là gì?"
];
const round=(n,d=4)=>Number(n.toFixed(d));
const words=(template,name)=>template.replace("{p}",name);
function buildItems(templates,variants=false){
  const items=[];
  for(let label=0;label<atlasFacts.length;label++){
    for(const template of templates){
      const original=words(template,atlasFacts[label].planet);
      const variantsList=variants?[
        original,"bạn ơi, "+original,original+" nhé",original+" ạ"
      ]:[original];
      for(const question of variantsList)
        items.push({question,label,fx:features(question)});
    }
  }
  return items;
}
export function atlasSplits(){
  return {train:buildItems(trainTemplates,true),
    dev:buildItems(devTemplates),test:buildItems(testTemplates)};
}
function predict(weights,item){
  const prob=probabilities(logits(weights,item.fx));
  let index=0;
  for(let i=1;i<CLASSES;i++)if(prob[i]>prob[index])index=i;
  return {index,confidence:prob[index],probabilityCorrect:prob[item.label]};
}
export function evaluateAtlas(weights,items){
  let hits=0,loss=0;
  const failures=[];
  for(const item of items){
    const result=predict(weights,item);
    if(result.index===item.label)hits++;
    else if(failures.length<8)failures.push({
      question:item.question,expected:atlasFacts[item.label].guardian,
      predicted:atlasFacts[result.index]?.guardian??"(chat class "+result.index+")"});
    loss-=Math.log(Math.max(result.probabilityCorrect,1e-12));
  }
  return {correct:hits,total:items.length,
    accuracy:round(hits/items.length),loss:round(loss/items.length),failures};
}
let cached=null,cachedMtime=-1;
export async function loadAtlas(){
  if(!existsSync(atlasCheckpointPath))return null;
  const metadata=JSON.parse(await readFile(atlasMetadataPath,"utf8"));
  if(metadata.parameters!==PARAMETERS||metadata.dataset_hash!==checksum)
    throw Error("Atlas checkpoint data/architecture mismatch");
  const info=await stat(atlasCheckpointPath);
  if(cached&&cachedMtime===info.mtimeMs)return cached;
  const buffer=await readFile(atlasCheckpointPath);
  if(buffer.byteLength!==PARAMETERS*4)throw Error("Atlas checkpoint length mismatch");
  cached=new Float32Array(PARAMETERS);
  Buffer.from(cached.buffer).set(buffer);
  cachedMtime=info.mtimeMs;
  return cached;
}
export function isAtlasQuestion(text){
  return /hành tinh|linh thú|hộ vệ|thú canh giữ|sinh vật linh thiêng/i.test(text);
}
export async function answerAtlas(question){
  if(!isAtlasQuestion(question))return null;
  const weights=await loadAtlas();
  if(!weights)return {text:"Mình chưa được huấn luyện bản đồ hành tinh. Hãy chạy bài train Atlas 20 hành tinh.",mode:"atlas_untrained"};
  const {index,confidence}=predict(weights,{fx:features(question),label:0});
  if(index>=atlasFacts.length||confidence<0.40)
    return {text:"Mình chưa nhận diện chắc chắn hành tinh này trong bản đồ đã học.",mode:"atlas_uncertain",confidence};
  const answer=atlasFacts[index];
  return {text:`Theo bản đồ đã học, hành tinh ${answer.planet} có linh thú ${answer.guardian}.`,
    mode:"atlas_learned",confidence,intent:"atlas_"+index};
}
export async function trainAtlas({epochs=45,onStatus=()=>{}}={}){
  if(!Number.isInteger(epochs)||epochs<1||epochs>100)throw RangeError("Invalid atlas epochs");
  if(atlasFacts.length>CLASSES||new Set(atlasFacts.map(x=>x.planet)).size!==atlasFacts.length)
    throw Error("Atlas dataset inconsistent");
  const sets=atlasSplits();
  // Fine-tune a COPY of the existing 1M chatbot weights. The chatbot
  // checkpoint is never overwritten: this is a separate specialized model.
  const original=await loadCheckpoint();
  const weights=original?new Float32Array(original):emptyWeights();
  const baseline=evaluateAtlas(weights,sets.test);
  const start=performance.now();
  let bestAccuracy=-1,bestLoss=Infinity,bestEpoch=0;
  let seed=839201;
  const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return(seed>>>0)/4294967296;};
  await mkdir(statePath,{recursive:true});
  for(let epoch=1;epoch<=epochs;epoch++){
    for(let j=sets.train.length-1;j>0;j--){
      const k=Math.floor(rand()*(j+1));
      [sets.train[j],sets.train[k]]=[sets.train[k],sets.train[j]];
    }
    let loss=0,correct=0;
    for(const item of sets.train){
      const p=probabilities(logits(weights,item.fx));
      let pred=0;
      for(let i=1;i<CLASSES;i++)if(p[i]>p[pred])pred=i;
      if(pred===item.label)correct++;
      loss-=Math.log(Math.max(1e-12,p[item.label]));
      const rate=.20*(.5+.5*(1-(epoch-1)/epochs));
      const scale=1/Math.sqrt(Math.max(item.fx.length,1));
      const grad=new Float32Array(CLASSES);
      for(let c=0;c<CLASSES;c++){
        grad[c]=p[c]-(c===item.label?1:0);
        weights[(PARAMETERS-CLASSES)+c]-=rate*grad[c]*.10;
      }
      for(const f of item.fx){
        const offset=f*CLASSES;
        for(let c=0;c<CLASSES;c++)weights[offset+c]-=rate*grad[c]*scale;
      }
    }
    const dev=evaluateAtlas(weights,sets.dev);
    const improved=dev.accuracy>bestAccuracy
      ||(dev.accuracy===bestAccuracy&&dev.loss<bestLoss);
    if(improved){
      bestAccuracy=dev.accuracy;bestLoss=dev.loss;bestEpoch=epoch;
      const temp=atlasCheckpointPath+".tmp";
      await writeFile(temp,Buffer.from(weights.buffer,weights.byteOffset,weights.byteLength));
      await rename(temp,atlasCheckpointPath);
      await writeFile(atlasMetadataPath,JSON.stringify({
        model:"microtalk/vi-1m · astral-atlas fine-tune",
        parameters:PARAMETERS,source:"copy of original MicroTalk 1M checkpoint",
        dataset_hash:checksum,entities:atlasFacts.length,
        best_epoch:epoch,dev_accuracy:dev.accuracy,dev_loss:dev.loss
      },null,2));
    }
    if(epoch===1||epoch%5===0||epoch===epochs){
      onStatus({epoch,epochs,train_loss:round(loss/sets.train.length),
        train_accuracy:round(correct/sets.train.length),
        dev_accuracy:dev.accuracy,best_dev_accuracy:bestAccuracy,
        elapsed_s:round((performance.now()-start)/1000,2)});
      await new Promise(r=>setImmediate(r));
    }
  }
  cached=null;cachedMtime=-1;
  const trained=await loadAtlas();
  const before=baseline,after=evaluateAtlas(trained,sets.test);
  let changed=0;
  if(original)for(let i=0;i<PARAMETERS;i++)if(trained[i]!==original[i])changed++;
  const report={task:"Learn 20 invented planet -> guardian associations",
    parameters:PARAMETERS,init:original?"original_chat_checkpoint":"zero",
    train_examples:sets.train.length,dev_examples:sets.dev.length,test_examples:sets.test.length,
    before:{correct:before.correct,total:before.total,accuracy:before.accuracy},
    after:{correct:after.correct,total:after.total,accuracy:after.accuracy},
    test_failures:after.failures,best_dev_accuracy:bestAccuracy,best_epoch:bestEpoch,
    changed_weights:original?changed:null,
    elapsed_s:round((performance.now()-start)/1000,2)};
  await writeFile(join(statePath,"atlas-report.json"),JSON.stringify(report,null,2));
  return report;
}
