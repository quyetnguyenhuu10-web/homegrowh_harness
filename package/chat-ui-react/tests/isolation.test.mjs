import {test} from 'node:test'
import assert from 'node:assert/strict'
import {writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {withConsumer,run} from './consumer-fixture.mjs'
test('installed UI renders caller-owned buffers without source or SDK-to-SDK dependencies',async()=>withConsumer(async fixture=>{
 await writeFile(resolve(fixture,'consumer.tsx'),`
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {ChatContainer} from '@hh/chat-ui-react'
import {ChatComposer} from '@hh/chat-ui-react/composer'
import {displayErrorMessage} from '@hh/chat-ui-react/types'
import {createChatRenderBuffer,selectionCore} from './ports.js'
const rows=createChatRenderBuffer([{type:'reply',id:'r',content:'Independent SDK'}])
const html=renderToStaticMarkup(createElement(ChatContainer,{composerComponent:ChatComposer,selectionCore,renderBuffer:rows,inputBuffer:{push(){}}}))
if(!html.includes('Independent SDK')||displayErrorMessage(new Error('failed'))!=='failed')throw Error('SDK render failed')
console.log('standalone-sdk-ok')
`)
 run('bun',['build','consumer.tsx','--target=node','--outdir=out'],fixture)
 assert.match(run(process.execPath,[resolve(fixture,'out/consumer.js')],fixture),/standalone-sdk-ok/)
}),120000)
