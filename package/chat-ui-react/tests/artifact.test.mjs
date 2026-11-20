import {test} from 'node:test'
import assert from 'node:assert/strict'
import {writeFile,readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {createRequire} from 'node:module'
import {withConsumer,run} from './consumer-fixture.mjs'
test('real packed UI composes installed headless ports in Node and browser consumers',async()=>withConsumer(async(fixture,installed)=>{
 const skeleton=await readFile(resolve(installed,'dist/desktop-skeleton.html'),'utf8')
 assert.match(skeleton,/hh-startup-skeleton/);assert.match(skeleton,/hh-skeleton-chat-header/)
 await writeFile(resolve(fixture,'consumer.tsx'),`
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {ChatContainer} from '@hh/chat-ui-react'
import {ChatComposer} from '@hh/chat-ui-react/composer'
import {ChatConversationHeader} from '@hh/chat-ui-react/header'
import {setLocale,translate} from '@hh/chat-ui-react/locale'
import {createImageGenerationHandle} from '@hh/chat-presentation-core'
import {ConversationSplitLayout} from '@hh/chat-ui-react/navigation/layout'
import {createConversationNavigationState} from '@hh/chat-ui-react/navigation/state'
import {createChatRenderBuffer,selectionCore} from './ports.js'
const buffer=createChatRenderBuffer([{id:'reply',type:'reply',content:'Packed SDK reply'}])
const html=renderToStaticMarkup(createElement(ChatContainer,{composerComponent:ChatComposer,selectionCore,renderBuffer:buffer,inputBuffer:{push(){}}}))
if(!html.includes('Packed SDK reply'))throw Error('Missing rendered reply')
if(!html.includes('class="chat-header"'))throw Error('Standalone SDK lost its default header')
const embedded=renderToStaticMarkup(createElement(ChatContainer,{composerComponent:ChatComposer,selectionCore,renderBuffer:buffer,inputBuffer:{push(){}},showHeader:false}))
if(embedded.includes('class="chat-header"')||!embedded.includes('Packed SDK reply'))throw Error('Embedded SDK must omit header without losing transcript')
const extracted=renderToStaticMarkup(createElement(ChatConversationHeader,{title:'Tên chat trong tab',newChatLabel:'Chat mới'}))
if(!extracted.includes('Tên chat trong tab')||!extracted.includes('class="chat-header"'))throw Error('Extracted SDK header is unavailable')
const layout=renderToStaticMarkup(createElement(ConversationSplitLayout,{navigation:{items:[],state:createConversationNavigationState(),requestBuffer:{push(){}}},children:'Independent layout'}))
if(!layout.includes('Independent layout'))throw Error('Missing layout')
setLocale('en');if(translate('personalization.languageTitle')!=='Display language')throw Error('Missing packed locale')
const rows=[];const handle=createImageGenerationHandle('owner','run','image',(row,initial)=>rows.push({row,initial}))
handle.update('generating');handle.finish([{id:'asset',mime:'image/png',size:1}])
if(rows.length!==3||rows[2].row.status!=='completed')throw Error('Broken image row lifecycle')
console.log('packed SDK consumer OK')
`)
 await writeFile(resolve(fixture,'build.ts'),`
import {resolve} from 'node:path'
for(const target of ['node','browser'] as const){const result=await Bun.build({entrypoints:[resolve(import.meta.dir,'consumer.tsx')],target,outdir:resolve(import.meta.dir,target),format:'esm',splitting:true,define:{'process.env.NODE_ENV':JSON.stringify('production')}});if(!result.success)throw new AggregateError(result.logs,target+' build failed')}
`)
 run('bun',['run',resolve(fixture,'build.ts')],fixture)
 assert.match(run(process.execPath,[resolve(fixture,'node/consumer.js')],fixture),/packed SDK consumer OK/)
 assert.doesNotMatch(await readFile(resolve(fixture,'browser/consumer.js'),'utf8'),/chat-workspace\/src|internal\/session|node:sqlite|node:worker_threads/)
 await writeFile(resolve(fixture,'types.ts'),`
import type {ChatContainerOptions,RecoverableSend} from '@hh/chat-ui-react/types'
import {ChatComposer} from '@hh/chat-ui-react/composer'
import {createChatRenderBuffer,selectionCore} from './ports.js'
// TypeScript must resolve declarations adjacent to the ESM export targets,
// including every public TSX subpath without a redundant explicit types condition.
type PackedPublicEntryDeclarations = [
  typeof import('@hh/chat-ui-react/composer'),
  typeof import('@hh/chat-ui-react/container'),
  typeof import('@hh/chat-ui-react/header'),
  typeof import('@hh/chat-ui-react/lazy'),
  typeof import('@hh/chat-ui-react/skeleton'),
  typeof import('@hh/chat-ui-react/navigation'),
  typeof import('@hh/chat-ui-react/navigation/layout'),
  typeof import('@hh/chat-ui-react/mcp'),
  typeof import('@hh/chat-ui-react/personalization'),
  typeof import('@hh/chat-ui-react/loading'),
  typeof import('@hh/chat-ui-react/error-banner'),
]
const packedDeclarations: PackedPublicEntryDeclarations | null = null
void packedDeclarations
const draft:RecoverableSend={id:'input',conversationId:'conversation',text:'hello'}
const recovery:ChatContainerOptions['recoveredSend']={revision:1,input:draft}
const options:ChatContainerOptions={composerComponent:ChatComposer,selectionCore,renderBuffer:createChatRenderBuffer(),inputBuffer:{push(){}},recoveredSend:recovery,showHeader:false}
void options
`)
 await writeFile(resolve(fixture,'tsconfig.json'),JSON.stringify({compilerOptions:{target:'ES2022',module:'ESNext',moduleResolution:'Bundler',strict:true,skipLibCheck:true,noEmit:true,types:[],jsx:'react-jsx'},include:['types.ts','ports.ts']}))
 const require=createRequire(import.meta.url)
 run(process.execPath,[resolve(require.resolve('typescript/package.json'),'../bin/tsc'),'-p',resolve(fixture,'tsconfig.json')],fixture)
 await writeFile(resolve(fixture,'tsconfig.nodenext.json'),JSON.stringify({compilerOptions:{target:'ES2022',module:'NodeNext',moduleResolution:'NodeNext',strict:true,skipLibCheck:true,noEmit:true,types:[],jsx:'react-jsx'},include:['types.ts','ports.ts']}))
 run(process.execPath,[resolve(require.resolve('typescript/package.json'),'../bin/tsc'),'-p',resolve(fixture,'tsconfig.nodenext.json')],fixture)
}),120000)
