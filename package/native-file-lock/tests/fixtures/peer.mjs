// Protocol fixture only, not an alternative OS lock implementation.
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
const mode=process.argv[2] ?? 'normal', pidFile=process.argv[3]
if(pidFile) writeFileSync(pidFile,String(process.pid))
let path, baseline, opened=false
const issue={source:'file_lock',operation:'open',type:'system_error',message:'original native failure',data:[{api:'CreateFileW',code:32,path:'original-path'}],causes:[{source:'os',operation:'root',type:'system_error',message:'root',data:[{code:123}],causes:[]}]}
const reply=(value=null,error=null,exit)=>process.stdout.write(JSON.stringify({value,error})+'\n',()=>{if(exit!==undefined)process.exit(exit)})
const restore=()=>{if(opened)writeFileSync(path,baseline)}
process.stdin.on('end',()=>{restore()})
createInterface({input:process.stdin,crlfDelay:Infinity}).on('line',line=>{
 const request=JSON.parse(line)
 if(request.operation==='open'){
  if(mode==='malformed'){process.stdout.write('not-json\n');return}
  if(mode==='error'){reply(null,issue);return}
  if(mode==='exit'){process.stderr.write(JSON.stringify(issue));process.exitCode=3;process.stdin.destroy();return}
  path=request.path;baseline=readFileSync(path,'utf8');opened=true;reply();return
 }
 if(request.operation==='read'){reply(mode==='badread'?42:readFileSync(path,'utf8'));return}
 if(request.operation==='write'){writeFileSync(path,request.text);reply();return}
 if(request.operation==='restore'){restore();reply();return}
 if(request.operation==='commit'){baseline=readFileSync(path,'utf8');reply();return}
 if(request.operation==='close'){
  restore();opened=false
  if(mode==='close_error'){reply(null,{...issue,operation:'close'});return}
  reply(null,null,mode==='close_exit'?3:0)
 }
})
