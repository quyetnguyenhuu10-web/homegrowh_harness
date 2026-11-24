import {readFileSync,writeFileSync} from "node:fs";
import {isDeepStrictEqual} from "node:util";
const lines=(p:string)=>readFileSync(p,"utf8").replace(/^\uFEFF/,"").trimEnd().split(/\r?\n/);
const a=lines("source.raw.jsonl"),b=lines("rust.raw.jsonl");
const results=a.map((line,i)=>{
 const left=JSON.parse(line),right=JSON.parse(b[i]);
 if(left.id!==right.id)throw Error("case identity mismatch");
 return {id:left.id,status:right.not_run?"NOT_RUN":isDeepStrictEqual(left,right)?"PASS":"FAIL",rawLineExact:line===b[i],outcomeEqual:isDeepStrictEqual(left.outcome,right.outcome),beforeEqual:isDeepStrictEqual(left.before,right.before),afterEqual:isDeepStrictEqual(left.after,right.after)};
});
console.log(JSON.stringify({source:a.length,rust:b.length,results},null,2));

