import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createNativeFileLockClient, isFileLockContention } from '../dist/index.js'
const scratch=new URL('../.test-artifacts/',import.meta.url)
const peer=fileURLToPath(new URL('./fixtures/peer.mjs',import.meta.url))
async function fixture(mode,work){
 await mkdir(scratch,{recursive:true});const dir=await mkdtemp(fileURLToPath(new URL('lock-',scratch)))
 const file=dir+'/file.txt',pid=dir+'/pid';await writeFile(file,'baseline')
 const client=createNativeFileLockClient({executable:process.execPath,args:[peer,mode,pid]})
 try{await work(client,file,pid)}finally{await rm(dir,{recursive:true,force:true})}
}
const envelope=value=>{assert.deepEqual(Object.keys(value).sort(),['causes','data','message','operation','source','type']);return true}
test('FIFO, restore, explicit commit and idempotent close retain native ownership until process close',async()=>fixture('normal',async(client,file,pid)=>{
 const held=await client.open(file), child=Number(await readFile(pid,'utf8'))
 try{
  const writing=held.write('temporary'), reading=held.read();await writing;assert.equal(await reading,'temporary')
  await held.restore();assert.equal(await held.read(),'baseline')
  await held.write('committed');await held.commit();await held.write('provisional')
  const closing=held.close();assert.equal(held.close(),closing);await closing
  assert.equal(await readFile(file,'utf8'),'committed')
  assert.throws(()=>process.kill(child,0),{code:'ESRCH'})
  await assert.rejects(held.read(),e=>e.type==='state_error')
 }finally{await held.close()}
}))
test('native acquisition errors keep their complete original six-field cause tree',async()=>fixture('error',async(client,file)=>{
 await assert.rejects(client.open(file),e=>{envelope(e);assert.equal(e.source,'file_lock');assert.equal(e.data[0].path,'original-path');assert.equal(e.causes[0].data[0].code,123);return true})
}))
test('malformed protocol fails with original body and JSON SyntaxError diagnostics',async()=>fixture('malformed',async(client,file)=>{
 await assert.rejects(client.open(file),e=>{envelope(e);assert.equal(e.operation,'read_output');assert.equal(e.data[0].line,'not-json');assert.equal(e.causes[0].data[0].name,'SyntaxError');return true})
}))
test('missing executable preserves spawn errno/syscall/path',async()=>{
 const client=createNativeFileLockClient({executable:fileURLToPath(new URL('../.test-artifacts/missing.exe',import.meta.url)),source:'caller'})
 await assert.rejects(client.open('file'),e=>{envelope(e);assert.equal(e.source,'caller');assert.equal(e.operation,'spawn');assert.equal(e.data[1].code,'ENOENT');assert.equal(typeof e.data[1].syscall,'string');return true})
})
test('read schema failures do not invent success and still permit deterministic cleanup',async()=>fixture('badread',async(client,file)=>{
 const held=await client.open(file);try{await assert.rejects(held.read(),e=>e.operation==='read'&&e.type==='protocol_error')}finally{await held.close()}
}))
test('close rejection is retained while the owned child is still reaped',async()=>fixture('close_error',async(client,file,pid)=>{
 const held=await client.open(file),child=Number(await readFile(pid,'utf8'))
 await assert.rejects(held.close(),e=>e.source==='file_lock'&&e.operation==='close')
 assert.throws(()=>process.kill(child,0),{code:'ESRCH'})
}))
test('abnormal exit after close ACK is failure, not a successful release',async()=>fixture('close_exit',async(client,file)=>{
 const held=await client.open(file);await assert.rejects(held.close(),e=>e.type==='process_error')
}))
test('native process exit keeps its structured stderr root cause',async()=>fixture('exit',async(client,file)=>{
 await assert.rejects(client.open(file),e=>e.operation==='process_exit'&&e.causes[0].source==='file_lock')
}))
test('contention classification is platform-specific and never includes access denied or unrelated layers',()=>{
 const e={source:'file_lock',operation:'open',type:'system_error',message:'native',data:[{api:'CreateFileW',code:32}],causes:[]}
 assert.equal(isFileLockContention(e,'win32'),true);assert.equal(isFileLockContention(e,'linux'),false)
 assert.equal(isFileLockContention({...e,data:[{api:'CreateFileW',code:5}]},'win32'),false)
 assert.equal(isFileLockContention({...e,source:'other'},'win32'),false)
 assert.equal(isFileLockContention({...e,data:[{api:'flock',code:11}]},'linux'),true)
})
test('configuration and path validation fail before spawning anything',async()=>{
 for(const options of [{},{executable:''},{executable:'node',args:[1]}])assert.throws(()=>createNativeFileLockClient(options),envelope)
 const client=createNativeFileLockClient({executable:process.execPath})
 for(const path of ['',null,'a\0b'])await assert.rejects(client.open(path),envelope)
})
