import { readFile, mkdir, rename, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const folder = fileURLToPath(new URL("../", import.meta.url));
export const statePath = join(folder,"state");
export const weightsPath = join(statePath,"weights.bin");
export const metadataPath = join(statePath,"weights.json");
export const intents = JSON.parse(await readFile(new URL("./intents.json",import.meta.url),"utf8"));
export const CLASSES = intents.length;
// A genuine trained multinomial linear classifier: 21,276 hashed ngram
// features x 47 intent logits + 47 biases = EXACTLY 1,000,019 scalars.
export const BUCKETS = 21276;
export const PARAMETERS = BUCKETS*CLASSES+CLASSES;
const CLASS_OFF = BUCKETS*CLASSES;
const mark = text => String(text||"").normalize("NFC").toLowerCase().trim()
  .replace(/\s+/g," ");
const accentless = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/đ/g,"d");
function hash(token){
  let n=2166136261;
  for(let i=0;i<token.length;i++)n=Math.imul(n^token.charCodeAt(i),16777619);
  return (n>>>0)%BUCKETS;
}
export function features(text) {
  const raw=mark(text).slice(0,380);
  const set=new Set();
  for(const s of [raw,accentless(raw)]){
    const chars=Array.from("^"+s+"$");
    for(let n=2;n<=4;n++)
      for(let i=0;i+n<=chars.length;i++)set.add(hash(n+":"+chars.slice(i,i+n).join("")));
    for(const word of s.split(/[^\p{L}\p{N}]+/u)){
      if(word.length>=2)set.add(hash("w:"+word));
    }
  }
  return [...set];
}
export function emptyWeights(){return new Float32Array(PARAMETERS);}
export function logits(weights,fx){
  const out=new Float64Array(CLASSES);
  const scale=1/Math.sqrt(Math.max(1,fx.length));
  for(let c=0;c<CLASSES;c++)out[c]=weights[CLASS_OFF+c];
  for(const f of fx){
    const pos=f*CLASSES;
    for(let c=0;c<CLASSES;c++)out[c]+=weights[pos+c]*scale;
  }
  return out;
}
export function probabilities(logitsValue){
  const result=new Float64Array(CLASSES);
  let max=-Infinity;
  for(const value of logitsValue)if(value>max)max=value;
  let sum=0;
  for(let c=0;c<CLASSES;c++){result[c]=Math.exp(logitsValue[c]-max);sum+=result[c];}
  for(let c=0;c<CLASSES;c++)result[c]/=sum;
  return result;
}
export function classify(weights,text){
  const proba=probabilities(logits(weights,features(text)));
  let index=0;
  for(let i=1;i<CLASSES;i++)if(proba[i]>proba[index])index=i;
  return {intent:intents[index].id,index,confidence:proba[index],probabilities:proba};
}
export function examples(training=true){
  const output=[];
  const fillers=["","?"," nhé"," ạ"," với"," đi"];
  for(let c=0;c<CLASSES;c++){
    const arr=intents[c].samples;
    const selected=training?arr.slice(0,-1):arr.slice(-1);
    for(const text of selected){
      for(const variant of training?[0,1,2,3,4,5,6,7,8]:[0]){
        let content=text;
        if(variant===1)content=text+"?";
        if(variant===2)content="bạn ơi "+text;
        if(variant===3)content=text+" nhé";
        if(variant===4)content=text+" ạ";
        if(variant===5)content=accentless(text);
        if(variant===6)content="cho mình hỏi "+text;
        if(variant===7)content=text+" với";
        if(variant===8)content="mình muốn biết "+text;
        output.push({fx:features(content),label:c});
      }
    }
  }
  return output;
}
function accuracy(weights,items){
  let correct=0,loss=0;
  for(const item of items){
    const p=probabilities(logits(weights,item.fx));
    let best=0;
    for(let i=1;i<CLASSES;i++)if(p[i]>p[best])best=i;
    if(best===item.label)correct++;
    loss-=Math.log(Math.max(p[item.label],1e-12));
  }
  return {accuracy:correct/Math.max(1,items.length),loss:loss/Math.max(1,items.length)};
}
const round=n=>Math.round(n*10000)/10000;
export async function train({epochs=20,onStatus=()=>{},stop=()=>false}={}){
  if(!Number.isInteger(epochs)||epochs<1||epochs>120)throw new RangeError("epochs must be 1..120");
  const data=examples(true),val=examples(false),weights=emptyWeights();
  const start=performance.now();let step=0,best=-1,bestEpoch=0;
  let seed=2147483;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return(seed>>>0)/4294967296;};
  onStatus({phase:"training",epochs,epoch:0,step,steps:epochs*data.length,
    examples:data.length,validation_examples:val.length,
    parameters:PARAMETERS,intents:CLASSES,loss:null,train_accuracy:null,elapsed_s:0});
  await mkdir(statePath,{recursive:true});
  for(let epoch=1;epoch<=epochs;epoch++){
    for(let i=data.length-1;i>0;i--){
      const j=Math.floor(random()*(i+1));
      [data[i],data[j]]=[data[j],data[i]];
    }
    let trainHits=0,trainLoss=0;
    for(let n=0;n<data.length;n++){
      if(stop()){onStatus({phase:"stopped",elapsed_s:round((performance.now()-start)/1000)});return;}
      const item=data[n],fx=item.fx;
      const p=probabilities(logits(weights,fx));
      let bestIndex=0;
      for(let j=1;j<CLASSES;j++)if(p[j]>p[bestIndex])bestIndex=j;
      trainHits+=Number(bestIndex===item.label);
      trainLoss-=Math.log(Math.max(1e-12,p[item.label]));
      const scale=1/Math.sqrt(Math.max(1,fx.length));
      const rate=0.15*(0.5+0.5*(1-(epoch-1)/epochs));
      const error=new Float32Array(CLASSES);
      for(let c=0;c<CLASSES;c++){
        error[c]=(p[c]-(c===item.label?1:0));
        weights[CLASS_OFF+c]-=rate*error[c]*0.10;
      }
      for(const f of fx){
        const pos=f*CLASSES;
        for(let c=0;c<CLASSES;c++)weights[pos+c]-=rate*error[c]*scale;
      }
      step++;
      if(step%512===0){
        onStatus({phase:"training",epoch,epochs,step,steps:epochs*data.length,
          parameters:PARAMETERS,examples:data.length,validation_examples:val.length,
          train_accuracy:round(trainHits/(n+1)),loss:round(trainLoss/(n+1)),
          elapsed_s:round((performance.now()-start)/1000)});
        await new Promise(resolve=>setImmediate(resolve));
      }
    }
    const heldout=accuracy(weights,val);
    if(heldout.accuracy>=best){
      best=heldout.accuracy;bestEpoch=epoch;
      await saveCheckpoint(weights,{best_epoch:bestEpoch,best_val_accuracy:round(best)});
    }
    onStatus({phase:"training",epoch,epochs,step,steps:epochs*data.length,
      parameters:PARAMETERS,examples:data.length,validation_examples:val.length,
      loss:round(trainLoss/data.length),train_accuracy:round(trainHits/data.length),
      val_accuracy:round(heldout.accuracy),best_val_accuracy:round(best),
      best_epoch:bestEpoch,elapsed_s:round((performance.now()-start)/1000)});
    await new Promise(resolve=>setImmediate(resolve));
  }
  onStatus({phase:"complete",epoch:epochs,epochs,step,steps:epochs*data.length,
    parameters:PARAMETERS,examples:data.length,validation_examples:val.length,
    best_val_accuracy:round(best),best_epoch:bestEpoch,
    elapsed_s:round((performance.now()-start)/1000)});
}
export async function saveCheckpoint(weights,metrics){
  if(weights.length!==PARAMETERS)throw Error("Parameter tensor length mismatch");
  await mkdir(statePath,{recursive:true});
  const temp=weightsPath+".tmp";
  const buffer=Buffer.from(weights.buffer,weights.byteOffset,weights.byteLength);
  await writeFile(temp,buffer);
  await rename(temp,weightsPath);
  await writeFile(metadataPath,JSON.stringify({model:"microtalk/vi-1m",parameters:PARAMETERS,
    intents:intents.map(x=>x.id),...metrics},null,2));
}
let cached=null,modified=0;
export async function loadCheckpoint(){
  if(!existsSync(weightsPath))return null;
  const file=await stat(weightsPath);
  if(cached&&modified===file.mtimeMs)return cached;
  const data=await readFile(weightsPath);
  if(data.length!==PARAMETERS*4)throw Error("Checkpoint weight count mismatch");
  const copy=new Float32Array(PARAMETERS);
  Buffer.from(copy.buffer).set(data);
  const meta=JSON.parse(await readFile(metadataPath,"utf8"));
  if(meta.parameters!==PARAMETERS||
    JSON.stringify(meta.intents)!==JSON.stringify(intents.map(x=>x.id)))
    throw Error("Checkpoint intent catalog mismatch");
  cached=copy;modified=file.mtimeMs;return cached;
}
export async function respond(prompt){
  const math=/(-?\d+(?:\.\d+)?)\s*([+*/-])\s*(-?\d+(?:\.\d+)?)/.exec(prompt);
  if(math){
    const a=Number(math[1]),b=Number(math[3]),op=math[2];
    if(op==="/"&&b===0)return {text:"Không thể chia cho 0.",mode:"arithmetic"};
    const number=op==="+"?a+b:op==="-"?a-b:op==="*"?a*b:a/b;
    return {text:"Kết quả là "+String(Number(number.toFixed(6)))+".",mode:"arithmetic"};
  }
  // Route the separately fine-tuned 1M-weight knowledge task without
  // damaging the original conversational intent checkpoint.
  if(/hành tinh|linh thú|hộ vệ|thú canh giữ|sinh vật linh thiêng/i.test(prompt)){
    const {answerAtlas}=await import("./atlas.mjs");
    const learned=await answerAtlas(prompt);
    if(learned)return learned;
  }
  const weights=await loadCheckpoint();
  if(!weights)throw Object.assign(new Error("Chưa có checkpoint. Mở MicroTalk để huấn luyện."),{status:503});
  const result=classify(weights,prompt);
  if(result.confidence<0.35||result.intent==="unknown")
    return {text:"Mình chưa hiểu rõ ý bạn. Bạn có thể nói cụ thể hơn không?",
      mode:"uncertain",confidence:result.confidence,intent:result.intent};
  const item=intents[result.index];
  let response=item.answers[Array.from(mark(prompt)).reduce((s,ch)=>s+ch.charCodeAt(0),0)%item.answers.length];
  if(response==="__DATE__")response="Hôm nay là ngày "+new Date().toLocaleDateString("vi-VN")+".";
  if(response==="__TIME__")response="Hiện tại là "+new Date().toLocaleTimeString("vi-VN",{hour:"2-digit",minute:"2-digit"})+" (giờ máy chủ).";
  return {text:response,mode:"neural_intent",intent:result.intent,confidence:result.confidence};
}
