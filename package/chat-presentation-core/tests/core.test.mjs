import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createChatRenderBuffer,createChatActivityBuffer,createChatContextUsageBuffer,createConversationActivityState,createRetryHandle,createImageGenerationHandle} from '../dist/index.js'

test("HISTORY-001 retains only the latest authoritative edge proof, including empty projection", () => {
 const b=createChatRenderBuffer()
 assert.equal(b.historyEdges(),undefined)
 b.reconcileSnapshot([],undefined,{requestId:0,hasMore:true,hasOlder:true,hasNewer:false})
 assert.deepEqual(b.historyEdges(),{hasOlder:true,hasNewer:false})
 b.batch([],"older",{requestId:1,hasMore:false,hasOlder:false,hasNewer:true})
 assert.deepEqual(b.historyEdges(),{hasOlder:false,hasNewer:true})
 b.batch([],"newer",{requestId:2,hasMore:true,hasOlder:true,hasNewer:true,rejected:true})
 assert.deepEqual(b.historyEdges(),{hasOlder:false,hasNewer:true})
 b.clear()
 assert.equal(b.historyEdges(),undefined)
})
const row=(id,content='hello')=>({id,type:'reply',content})
const error=e=>e.source==='chat_presentation_core' && e.type==='validation_error' && Array.isArray(e.data) && Array.isArray(e.causes)
test('default reconciles IDs within and across pages without mutating input',()=>{
 const initial=[row('a')],b=createChatRenderBuffer(initial),events=[];b.subscribe(e=>events.push(e))
 b.append([row('a'),row('b','old'),row('b','new')]);b.prepend([row('a'),row('c')])
 assert.deepEqual(b.snapshot().map(x=>x.id),['c','a','b']);assert.equal(b.snapshot()[2].content,'new');assert.equal(initial.length,1)
 assert.equal(events.length,2)
})
test('equal updates keep row identity and do not notify, existing ID still returns true',()=>{
 const r=row('a'),b=createChatRenderBuffer([r]);let n=0;b.subscribe(()=>n++)
 b.append([row('a')]);assert.equal(b.update('a',row('a')),true);assert.equal(b.update('missing',row('missing')),false)
 assert.equal(b.snapshot()[0],r);assert.equal(n,0)
 b.update('a',row('a','changed'));assert.equal(n,1)
})
test('snapshot array ownership is explicit, caller-supplied equality is honored',()=>{
 const b=createChatRenderBuffer([row('a')],{equals:(a,c)=>a.id===c.id});const copy=b.snapshot();copy.length=0
 assert.equal(b.snapshot().length,1);b.append([row('a','different')]);assert.equal(b.snapshot()[0].content,'hello')
})
test('clear/reinsert in batch retains identity and page-only response is delivered',()=>{
 const a=row('a'),b=createChatRenderBuffer([a]),events=[];b.subscribe(e=>events.push(e))
 b.batch([{type:'clear'},{type:'append',items:[row('a')]}],'newer',{requestId:1,hasMore:false})
 assert.equal(b.snapshot()[0],a);assert.equal(events.length,1)
 b.batch([],'older',{requestId:2,hasMore:false,rejected:true});assert.equal(events.length,2);assert.equal(events[1].response.rejected,true)
})
test('repeated backend snapshots patch the UI incrementally and preserve historical row identities',()=> {
 const history=Array.from({length:239},(_,i)=>({id:'history-'+i,type:'tool',payload:{nested:{content:'a'.repeat(2048),index:i}}}))
 const last={id:'live',type:'reply',content:'first'}
 const b=createChatRenderBuffer([...history,last]),events=[]
 b.subscribe(change=>events.push(change))
 const snapshot=()=>b.snapshot().map(row=>structuredClone(row))
 for(let i=0;i<80;i++)b.reconcileSnapshot(snapshot())
 assert.equal(events.length,0,'identical backend snapshots must not notify/mount again')
 assert.equal(b.snapshot()[100],history[100])
 const updated=snapshot();updated.at(-1).content='streaming'
 b.reconcileSnapshot(updated)
 assert.equal(events.length,1)
 assert.deepEqual(events[0].mutations.map(m=>m.type),['update'])
 assert.equal(b.snapshot()[100],history[100])
 const beforeInsert=b.snapshot()
 const inserted=[...snapshot().slice(0,100),{id:'middle',type:'user',content:'new'},...snapshot().slice(100)]
 b.reconcileSnapshot(inserted)
 assert.equal(events.length,2)
 assert.deepEqual(events.at(-1).mutations.map(m=>m.type),['splice'])
 assert.equal(events.at(-1).mutations[0].index,100)
 assert.equal(events.at(-1).mutations[0].deleteCount,0)
 assert.equal(b.snapshot()[101],beforeInsert[100])
 b.reconcileSnapshot(b.snapshot().filter(row=>row.id!=='middle').map(row=>structuredClone(row)))
 assert.equal(events.length,3)
 assert.equal(events.at(-1).mutations[0].type,'splice')
 assert.equal(events.at(-1).mutations[0].deleteCount,1)
 assert.equal(b.snapshot()[100],history[100])
 const receipt={requestId:12,hasMore:false}
 b.reconcileSnapshot(snapshot(),'older',receipt)
 assert.equal(events.length,4)
 assert.deepEqual(events.at(-1).mutations,[])
 assert.equal(events.at(-1).response,receipt)
})
test('a truly unrelated/empty viewport still signals the existing scroll-height reset',()=>{
 const b=createChatRenderBuffer([row('original')]),events=[];b.subscribe(change=>events.push(change))
 b.reconcileSnapshot([row('unrelated')]);assert.deepEqual(events.at(-1).mutations.map(m=>m.type),['clear','append'])
 b.reconcileSnapshot([]);assert.deepEqual(events.at(-1).mutations.map(m=>m.type),['clear'])
})
test('trim, clear and prepend mutations preserve ordering',()=>{
 const b=createChatRenderBuffer([row('a'),row('b'),row('c')]);b.trimStart(1.8);b.trimEnd(1);assert.deepEqual(b.snapshot().map(r=>r.id),['b'])
 b.prepend([row('x')]);b.batch([{type:'update',id:'b',item:row('b','next')},{type:'trim_start',count:1}]);assert.equal(b.snapshot()[0].content,'next');b.clear();assert.deepEqual(b.snapshot(),[])
})
test('legacy TUI policy keeps duplicates, live snapshot and no-op update notifications',()=>{
 const a=row('a'),b=createChatRenderBuffer([a],{reconcile:false,snapshot:'live'}),live=b.snapshot(),events=[];b.subscribe(e=>events.push(e))
 b.append([row('a')]);assert.equal(live.length,2);assert.equal(b.snapshot(),live)
 b.update('a',row('a'));b.append([]);assert.deepEqual(events.map(e=>e.type),['append','update','append'])
 b.batch([{type:'clear'},{type:'append',items:[row('x')]}]);assert.equal(events.at(-1).mutations.length,2)
})
test('error banners are notifications, never transcript rows',()=>{
 const b=createChatRenderBuffer(),events=[];b.subscribe(e=>events.push(e));b.push({type:'error_banner',summary:'bad',raw:'root',status:'error'})
 assert.deepEqual(b.snapshot(),[]);assert.equal(events[0].type,'error_banner')
})
test('subscribers can unsubscribe; caller observer errors are not swallowed',()=>{
 const b=createChatRenderBuffer(),failure={source:'caller',operation:'observe',type:'test',message:'root',data:[{code:7}],causes:[]}
 const off=b.subscribe(()=>{throw failure});assert.throws(()=>b.push(row('a')),e=>e===failure);assert.equal(b.snapshot().length,1);off();b.push(row('b'));assert.equal(b.snapshot().length,2)
})
test('simple buffers deduplicate by value and have independent ownership',()=>{
 const b=createChatActivityBuffer(),c=createChatContextUsageBuffer({used:null,limit:0});let n=0,m=0;const off=b.subscribe(()=>n++);c.subscribe(()=>m++)
 b.set('busy');b.set('busy');off();b.set('');c.set({used:null,limit:0});c.set({used:1,limit:10});assert.equal(n,1);assert.equal(m,1)
})
test('pending is a local hint, not running, and stale rollback cannot erase newer intent',()=>{
 const a=createConversationActivityState(),old=a.beginPending('c','s'),newer=a.beginPending('c','s');old()
 assert.equal(a.isBusy('c'),true);assert.equal(a.isRunning('c'),false);newer();assert.equal(a.isBusy('c'),false)
})
test('Host activity takes over pending and terminal cannot be revived by delayed starts',()=>{
 const a=createConversationActivityState(),rollback=a.beginPending('c','s')
 a.observe({conversationId:'c',sendId:'s',status:'running',startedAtMs:12,prompt:'hi',pauseState:'paused'});rollback()
 assert.deepEqual(a.running('c'),{sendId:'s',startedAtMs:12,prompt:'hi',pauseState:'paused'})
 a.observe({conversationId:'c',sendId:'s',status:'completed'});const revision=a.revision();a.observe({conversationId:'c',sendId:'s',status:'running'});a.beginPending('c','s')()
 assert.equal(a.revision(),revision);assert.equal(a.isBusy('c'),false)
})
test('activity is conversation/send scoped; forget releases only selected owner',()=>{
 const a=createConversationActivityState();a.observe({conversationId:'a',sendId:'one',status:'running'});a.observe({conversationId:'a',sendId:'two',status:'running'});a.observe({conversationId:'b',sendId:'one',status:'running'})
 a.observe({conversationId:'a',sendId:'one',status:'failed'});assert.equal(a.isRunning('a'),true);a.forget('a');assert.equal(a.isBusy('a'),false);assert.equal(a.isRunning('b'),true)
})
const retry=(attempt=1,status='running')=>({id:'retry:x',type:'tool',name:'retry',payload:{status,attempt,maximum:3,turnId:'t'},lifecycle:{status,startedAtMs:10}})
test('retry is caller-driven, monotonic and cannot reopen after settlement',()=>{
 const rows=[],h=createRetryHandle('retry:x',(row,initial)=>rows.push({row,initial}));h.apply(retry(2));assert.equal(h.apply(retry(1)),false)
 assert.equal(h.settle('completed',9),false);assert.equal(h.settle('completed',30),true);assert.equal(h.apply(retry(3)),false);assert.deepEqual(rows.map(r=>r.initial),[true,false]);assert.equal(rows[1].row.lifecycle.finishedAtMs,30)
})
test('retry has no implicit clock/completion and rejects identity or lifecycle mismatch',()=>{
 const h=createRetryHandle('retry:x',()=>{});h.apply(retry());assert.equal(h.settle('completed'),false)
 assert.equal(h.current().lifecycle.status,'running');assert.throws(()=>createRetryHandle('wrong',()=>{}),error)
 assert.throws(()=>h.apply({...retry(),id:'other'}),error);assert.throws(()=>h.apply({...retry(),payload:{...retry().payload,status:'failed'}}),error)
})
test('image owns exactly one caller-correlated row and does not schedule completion',()=>{
 const rows=[],h=createImageGenerationHandle('owner','run','item',(row,initial)=>rows.push({row,initial}));assert.equal(rows[0].row.status,'running');assert.equal(h.update('generating'),true);assert.equal(h.update('running'),false)
 assert.throws(()=>h.finish([]),error);h.finish([{id:'hash',mime:'image/png',size:3}]);assert.equal(h.fail(),false);assert.equal(h.update('running'),false);assert.equal(new Set(rows.map(x=>x.row.id)).size,1);assert.deepEqual(rows.map(x=>x.initial),[true,false,false])
})
test('failed image has no completed assets; errors retain six-field envelope',()=>{
 const rows=[],h=createImageGenerationHandle('o','r','i',row=>rows.push(row));h.fail();assert.equal(rows.at(-1).status,'failed');assert.deepEqual(rows.at(-1).images,[])
 assert.throws(()=>createImageGenerationHandle('','r','i',()=>{}),e=>error(e)&&Object.keys(e).sort().join(',')==='causes,data,message,operation,source,type')
})
