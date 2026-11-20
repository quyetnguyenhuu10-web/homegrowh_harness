import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {inventory,within} from './source_inventory.mjs'

// This validates authored production source roots only. Compiler libraries and
// dependency declarations are normal type inputs, not artifact/consumer tests.
export function validateTypeOwners(plan,output){
 const root=path.resolve(plan.root),scratch=path.resolve(output,'..','type-owner-configs')
 if(!within(root,scratch)||!within(root,path.resolve(output)))throw Error('Validation output must remain in workspace')
 fs.mkdirSync(scratch,{recursive:true})
 const model=inventory(root,()=>{}),owners=[...new Set(plan.changes.map(c=>c.owner))],results=[]
 const compiler=fileURLToPath(new URL('../../node_modules/typescript/bin/tsc',import.meta.url))
 for(const id of owners){
  const owner=[...model.owners.values()].find(o=>o.id===id),config=path.resolve(root,owner.directory,'tsconfig.json')
  if(!fs.existsSync(config)){results.push({owner:id,status:'unavailable',reason:'no authored tsconfig'});continue}
  const files=[...model.files.values()].filter(f=>f.language==='typescript'&&f.owner.id===id).map(f=>f.absolute)
  const wrapper=path.join(scratch,id.replaceAll('/','__')+'.json')
  fs.writeFileSync(wrapper,JSON.stringify({extends:config,compilerOptions:{noEmit:true,incremental:false,composite:false},files,include:[],exclude:[]},null,2))
  const result=spawnSync(process.execPath,[compiler,'--noEmit','--pretty','false','-p',wrapper],{cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:24*1024*1024,timeout:120000})
  const text=(result.stdout??'')+(result.stderr??'')
  const diagnostics=text.split(/\r?\n/).filter(line=>/error TS\d+:/.test(line)).map(line=>{
   const m=line.match(/^(.*?)(?:\((\d+),(\d+)\))?: error TS(\d+): (.*)$/)
   if(!m)return {file:'',code:'unknown',message:line}
   const file=path.isAbsolute(m[1])?path.relative(root,m[1]):m[1]
   return {file:file.replaceAll('\\','/'),code:m[4],message:m[5]}
  })
  const status=result.error?'tool-error':result.status===0?'pass':diagnostics.length?'source-errors':'tool-error'
  results.push({owner:id,status,exitCode:result.status,files:files.length,diagnostics,output:text,error:result.error?.message})
  console.log(`${id}: ${status} (${diagnostics.length} diagnostics, ${files.length} source roots)`)
 }
 const report={schemaVersion:1,compiler,sourceOnly:true,results}
 fs.writeFileSync(output,JSON.stringify(report,null,2))
 return report
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{
  const [planPath,output]=process.argv.slice(2);if(!planPath||!output)throw Error('Usage: type_contract_validate.mjs PLAN OUTPUT')
  const report=validateTypeOwners(JSON.parse(fs.readFileSync(planPath,'utf8')),path.resolve(output))
  if(report.results.some(r=>r.status==='tool-error'||r.status==='unavailable'))process.exitCode=2
 }catch(cause){console.error(cause);process.exitCode=2}
}
