import {spawn,spawnSync} from 'node:child_process'
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('../../..',import.meta.url))
const suite=process.argv.includes('--first-send')?'first_send':'stream_scroll'
const audit=resolve(root,'.verify-audit');await mkdir(audit,{recursive:true})
const temporary=await mkdtemp(resolve(audit,'stream-scroll-'))
const built=spawnSync('bun',[resolve(root,'plugins/chat-workspace/test/stream_scroll/build-fixture.ts'),
 resolve(root,`plugins/chat-workspace/test/${suite}/fixture.tsx`),temporary],{stdio:'inherit',windowsHide:true})
if(built.error)throw built.error
if(built.status!==0)throw Error('Stream scroll fixture build failed')
await writeFile(resolve(temporary,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./fixture.css"><style>#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script type="module" src="./fixture.js"></script></body></html>')
const require=createRequire(resolve(root,'host/desktop/package.json'))
const env={...process.env,HH_UI_SCROLL_AUDIT:temporary};delete env.ELECTRON_RUN_AS_NODE
const child=spawn(require('electron'),[resolve(root,`plugins/chat-workspace/test/${suite}/browser.cjs`),...process.argv.slice(2)],{env,windowsHide:true,stdio:'inherit'})
const timer=setTimeout(()=>{console.error('Stream scroll fixture timed out');child.kill()},60000)
try{
 const code=await new Promise((done,reject)=>{child.once('error',reject);child.once('exit',done)})
 process.exitCode=code??1;console.log(JSON.stringify({artifacts:temporary}))
}finally{clearTimeout(timer)}
