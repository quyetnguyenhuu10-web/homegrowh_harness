import {readFileSync} from "node:fs";import {isDeepStrictEqual as eq} from "node:util";
const lines=(p:string)=>readFileSync(p,"utf8").replace(/^\uFEFF/,"").trimEnd().split(/\r?\n/);
const a=lines("source.raw.jsonl"),b=lines("rust.raw.jsonl");
if(a.length!==b.length)throw Error("count mismatch");
const rows=a.map((line,i)=>{const l=JSON.parse(line),r=JSON.parse(b[i]);if(l.id!==r.id)throw Error("identity mismatch");
return {id:l.id,status:eq(l,r)?"PASS":"FAIL",rawLineExact:line===b[i],openEqual:eq(l.opened,r.opened),traceEqual:eq(l.trace,r.trace),stepsEqual:eq(l.steps,r.steps),beforeEqual:eq(l.before,r.before),afterEqual:eq(l.after,r.after),stepResults:l.steps.map((s,j)=>({op:s.op,outcomeEqual:eq(s.outcome,r.steps[j]?.outcome),diskEqual:eq(s.disk,r.steps[j]?.disk),traceLengthEqual:s.traceLength===r.steps[j]?.traceLength}))}});
console.log(JSON.stringify({source:a.length,rust:b.length,rows},null,2));

