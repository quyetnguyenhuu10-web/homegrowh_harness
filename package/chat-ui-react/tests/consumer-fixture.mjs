import assert from 'node:assert/strict'
import {mkdir,mkdtemp,writeFile,rm,lstat,readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
export const root=fileURLToPath(new URL('..',import.meta.url))
export function run(command,args,cwd) {
 const npm=command==='npm';if(npm)assert.ok(process.env.npm_execpath,'Run via npm test')
 const result=spawnSync(npm?process.execPath:command,npm?[process.env.npm_execpath,...args]:args,{cwd,encoding:'utf8',windowsHide:true,maxBuffer:16*1024*1024})
 assert.ifError(result.error);assert.equal(result.status,0,result.stdout+result.stderr);return result.stdout
}
/** Consumer-side composition, not dependencies of any SDK. All three artifacts
 * are installed through npm; no manual copies into node_modules or source aliases. */
export async function withConsumer(use) {
 const scratch=resolve(root,'.test-artifacts');await mkdir(scratch,{recursive:true})
 const fixture=await mkdtemp(resolve(scratch,'react-consumer-'))
 try {
  const deps={react:'19.3.0','react-dom':'19.3.0'}
  for(const name of ['chat-ui-react','chat-presentation-core','composer-selection-core']) {
   const owner=resolve(root,'..',name)
   const metadata=JSON.parse(run('npm',['pack','--json','--ignore-scripts','--pack-destination',fixture],owner))[0]
   assert.ok(metadata.files.every(file=>!file.path.startsWith('src/')&&!file.path.includes('node_modules/')))
   deps['@hh/'+name]='file:./'+metadata.filename
  }
  await writeFile(resolve(fixture,'package.json'),JSON.stringify({name:'independent-presentation-consumer',private:true,type:'module',dependencies:deps}))
  run('npm',['install','--ignore-scripts','--no-audit','--no-fund'],fixture)
  const installed=resolve(fixture,'node_modules/@hh/chat-ui-react')
  assert.equal((await lstat(installed)).isSymbolicLink(),false)
  const manifest=JSON.parse(await readFile(resolve(installed,'package.json'),'utf8'))
  const ownManifest=JSON.parse(await readFile(resolve(root,'package.json'),'utf8'))
  assert.equal(manifest.version,ownManifest.version)
  assert.ok(Object.keys(manifest.dependencies).every(name=>!name.startsWith('@hh/')))
  assert.ok(Object.values(manifest.dependencies).every(spec=>!spec.startsWith('file:')))
  await writeFile(resolve(fixture,'ports.ts'),`
import * as core from '@hh/composer-selection-core'
import {createChatRenderBuffer as createBuffer} from '@hh/chat-presentation-core'
import type {ChatRenderItem} from '@hh/chat-ui-react/types'
import type {ComposerSelectionPort} from '@hh/chat-ui-react/selection-port'
export const selectionCore:ComposerSelectionPort={...core,validateComposerItems:items=>core.validateComposerItems(items,{allowEmptyModels:true})}
export const createChatRenderBuffer=(rows:readonly ChatRenderItem[]=[])=>createBuffer(rows)
`)
  await use(fixture,installed)
 }finally{await rm(fixture,{recursive:true,force:true})}
}
