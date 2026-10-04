/** @jsxImportSource @opentui/solid */
import { testRender } from '@opentui/solid';
import { LiveTimelineReducer, liveEventActivityLabel } from './src/runtime/live-timeline.ts';
import { MessageView } from './src/message-ui.tsx';

const reducer=new LiveTimelineReducer();
reducer.beginTurn('T','hello');
const first=reducer.items.find(x=>x.type==='message'&&x.role==='assistant');
if(!first||first.type!=='message'||first.activityLabel!=='Preparing request…') throw new Error('missing preparing slot');
const assistantId=first.id;
for(const label of ['Opening runtime…','Registering session…','Starting model request…','Waiting for model…']) reducer.activity(label);
const same=reducer.items.find(x=>x.type==='message'&&x.id===assistantId);
if(!same||same.type!=='message'||same.activityLabel!=='Waiting for model…') throw new Error('activity slot identity changed');
const event={kind:'event',sequence:1,timestamp_ms:1,source:'provider',level:2,type:'data',references:[{type:'stream_id',value:'s1'}],data:{phase:'request',raw:JSON.stringify({id:'r1',choices:[{delta:{reasoning_content:'think'}}]})}};
reducer.event(event);
const takeover=reducer.items.find(x=>x.type==='message'&&x.id===assistantId);
if(!takeover||takeover.type!=='message'||takeover.reasoning!=='think'||takeover.activityLabel!==undefined) throw new Error('reasoning did not takeover same row');
console.log('same row takeover',assistantId);

reducer.tool({id:'tool:1',callId:'c1',name:'read',input:{filePath:'a.ts'},status:'running',callPresent:true});
reducer.activity('Starting model request…');
const nextPending=reducer.items.at(-1);
if(!nextPending||nextPending.type!=='message'||nextPending.id===assistantId||nextPending.activityLabel!=='Starting model request…') throw new Error('new post-tool activity slot not created after tool');
console.log('post-tool slot',nextPending.id);

let t=await testRender(()=><MessageView role='assistant' content='' first={false} pending={true} activityLabel='Opening runtime…'/>,{width:80,height:6});
await t.renderOnce(); let frame=t.captureCharFrame(); if(!frame.includes('Opening runtime…')) throw new Error(frame); t.renderer.destroy();
t=await testRender(()=><MessageView role='assistant' content='' first={false} pending={true} reasoning='think'/>,{width:80,height:6});
await t.renderOnce(); frame=t.captureCharFrame(); if(!frame.includes('Thinking')) throw new Error(frame); t.renderer.destroy();
console.log('activity/thinking renderer passed');
