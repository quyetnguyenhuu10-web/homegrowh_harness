import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createChatClientState} from '../dist/index.js'
import {renderBuffer,render} from './fixtures.mjs'
for(const throws of [false,true]) test(`real terminal activity is applied before ${throws?'failing':'synchronous'} row observers`,()=>{
 let running=true,armed=false,observations=0
 const fault=Error('row observer failure')
 const ui=createChatClientState({
  createRenderBuffer(){const buffer=renderBuffer(),batch=buffer.batch;buffer.batch=function(...args){
   if(armed){observations++;assert.equal(running,false);if(throws)throw fault}
   return batch.apply(this,args)
  };return buffer},
  navigation:{open(){}},activity:{observe(event){running=event.status==='running'},forget(){}},
  contextUsage:{set(){}},maxRenderRows:20,isRow:value=>!!value&&typeof value.type==='string',
 })
 ui.open('a','v')
 ui.receive(render([{type:'reply',id:'answer',content:'exact original answer',activeSessionId:'send'}]))
 armed=true
 const receive=()=>ui.receive({type:'activity',activity:{conversationId:'a',sendId:'send',status:'completed'}})
 if(throws)assert.throws(receive,cause=>cause===fault);else receive()
 assert.equal(running,false);assert.equal(observations,1)
})
