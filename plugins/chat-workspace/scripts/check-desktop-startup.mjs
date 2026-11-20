import {spawn,spawnSync} from 'node:child_process'
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('../../..',import.meta.url))
const audit=resolve(root,'.verify-audit');await mkdir(audit,{recursive:true})
const temporary=await mkdtemp(resolve(audit,'desktop-startup-'))
const menu=process.argv.includes('--model-menu')
if(menu){
 const built=spawnSync('bun',['build',resolve(root,'plugins/chat-workspace/test/desktop_startup/model_menu.tsx'),
  '--target=browser','--production','--outdir',temporary],{stdio:'inherit',windowsHide:true})
 if(built.error)throw built.error
 if(built.status!==0)throw Error('Model menu fixture build failed')
 await writeFile(resolve(temporary,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./model_menu.css"><style>#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script type="module" src="./model_menu.js"></script></body></html>')
}
const require=createRequire(resolve(root,'host/desktop/package.json'))
if(!menu){
 const {build}=require('esbuild')
 // Exercise the identical authoritative Public preload entry used by the
 // production Desktop bundle, not a retired forwarding shim.
 await build({entryPoints:[resolve(root,'host/desktop/src/desktop_preload.public.ts')],bundle:true,platform:'node',format:'cjs',outfile:resolve(temporary,'preload.cjs'),external:['electron'],loader:{'.css':'text'},sourcemap:false})
}
const env={...process.env,HH_UI_STARTUP_AUDIT:temporary};delete env.ELECTRON_RUN_AS_NODE
const child=spawn(require('electron'),[resolve(root,`plugins/chat-workspace/test/desktop_startup/${menu?'model_menu.cjs':'browser.cjs'}`),...process.argv.slice(2)],{env,windowsHide:true,stdio:'inherit'})
const timer=setTimeout(()=>{console.error('Startup fixture timed out');child.kill()},60000)
try{
 const code=await new Promise((done,reject)=>{child.once('error',reject);child.once('exit',done)})
 process.exitCode=code??1
 console.log(JSON.stringify({artifacts:temporary}))
}finally{clearTimeout(timer)}
