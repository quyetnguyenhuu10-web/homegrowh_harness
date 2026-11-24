import {registerHooks,createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdirSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';import {pathToFileURL} from 'node:url';
const aliases={'@hh/native-file-lock':'package/native-file-lock/src/client.public.ts','@hh/error-contract':'package/error_contract/src/error.public.ts','@hh/desktop-protocol':'package/desktop_protocol/src/protocol.public.ts','@hh/tool-status':'lib/tool-status/src/tool_status.public.ts','@hh/tool-status/tool_status.json':'lib/tool-status/tool_status.json','@hh/parse-token':'lib/parse-token/src/parse_token.public.ts','@hh/parse-token/token.json':'lib/parse-token/src/token.json','@hh/tool-presentation-dispatcher':'package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts','@hh/conversation-timeline':'package/conversation-timeline/src/transcript.public.ts','@hh/chat-client/intervention':'package/chat-client/src/intervention.public.ts','@hh/message-hub/channel':'lib/message_hub/ts/channel.public.ts','@hh/desktop-session':'package/chat-workspace/internal/session/src/session.public.ts','@hh/mcp-workspace':'lib/mcp-workspace/index.ts','@hh/session-runtime-v2':'lib/session-runtime-v2/src/index.ts','@hh/file-change-ledger':'package/file-change-ledger/src/index.ts'};
const third={};for(const [name,owner] of [['smol-toml','package/chat-workspace'],['cbor-x','lib/session-runtime-v2'],['ajv','lib/mcp-workspace']]){try{third[name]=pathToFileURL(createRequire('D:/homegrowh_harness/'+owner+'/package.json').resolve(name)).href}catch{}}
registerHooks({resolve(s,c,next){if(aliases[s])return next(new URL('../'+aliases[s],import.meta.url).href,c);if(third[s])return next(third[s],c);try{return next(s,c)}catch(e){if(s.startsWith('.')&&s.endsWith('.js'))return next(s.slice(0,-3)+'.ts',c);throw e}}});
const {createWorkspaceBackendService}=await import('../plugins/chat-workspace/scripts/workspace-backend-service.mjs');
const fixture=JSON.parse(readFileSync('independent-k021-c001/worker3-service-fixtures.json','utf8'));
const exe=resolve('D:/homegrowh_harness/executable/homegrowth_harness.exe');
const base=resolve('independent-k021-c001/worker3-service-data');const out=[];
const capture=e=>e instanceof Error?{native:Object.fromEntries(Object.getOwnPropertyNames(e).map(k=>[k,e[k]]))}:{error:e};
for(const c of fixture.cases){const p=join(base,c.name),root=join(p,'metadata'),repo=join(p,'source');rmSync(p,{recursive:true,force:true});mkdirSync(repo,{recursive:true});mkdirSync(root);const log=[];let mode='',defer=null,pending,flatRows=[];
const local={appRoot:resolve('.'),workspaceRoot:root,runtimePath:resolve(fixture.config.runtime),nativeExecutable:exe,protocolPath:resolve(fixture.config.protocol),protocols:JSON.parse(readFileSync(fixture.config.protocol,'utf8')),workspaceConfigPath:join(p,'workspace.toml'),mcpConfigPath:join(p,'mcp.toml'),initialConversationId:fixture.config.initialConversationId,initialRepositoryPath:fixture.config.initialRepositoryPath};
const service=createWorkspaceBackendService({loadLocalConfig:async()=>local,emit:(name,payload)=>log.push(['emit',name,structuredClone(payload)]),sendSession:async()=>{throw Error('unexpected Send')},callRoot:async(op,args)=>{
log.push(['peer',op,structuredClone(args)]);
if(op==='root.conversation.create'){const flat={id:args.conversationId,title:'Fixture '+args.conversationId,directory:'R:/fixture/'+args.conversationId,databaseFile:'conversation.db'};flatRows.push(flat);return flat;}
if(op==='root.conversation.delete'){if(mode==='rollback-fails')throw {source:'fixture_peer',operation:'delete',type:'fixture_error',message:'controlled rollback rejection',data:[{id:args.conversationId}],causes:[]};if(mode==='wrong-receipt')return {deletedId:'wrong'};flatRows=flatRows.filter(row=>row.id!==args.conversationId);return {deletedId:args.conversationId};}
if(op==='root.conversation.list'){if(defer){defer.started();return await defer.promise;}return structuredClone(flatRows);}
throw Error('unexpected peer '+op)
}});
const run=async(key,fn)=>{try{const v=await fn();log.push([key,v===undefined?null:v]);return v}catch(e){log.push([key,capture(e)]);return undefined}};
for(const step of c.steps){if(step==='initialize')await run(step,async()=>{await service.initialize();return true});else if(step==='close')await run(step,()=>service.handle('workspace.close'));else if(step==='repository.snapshot'||step==='snapshot')await run(step,()=>service.handle('repository.snapshot',{}));else if(step.startsWith('create-')){
const id=step==='create-valid'?'chat':step==='create-second'?'second':'orphan';if(id==='orphan'){mkdirSync(join(root,id));mode=step==='create-orphan-rollback-fails'?'rollback-fails':'';}
await run(step,()=>service.handle('conversation.create',{conversationId:id,repositoryPath:repo}));mode='';
}else if(step.startsWith('delete-')){mode=step==='delete-wrong-receipt'?'wrong-receipt':'';await run(step,()=>service.handle('conversation.delete',{conversationId:'chat'}));mode='';log.push(['repo-exists',existsSync(join(root,'chat','repo.json'))]);}
else if(step==='defer-list'){let started,resolveList;const gate=new Promise(r=>started=r);const promise=new Promise(r=>resolveList=r);const stale=structuredClone(flatRows);defer={started,promise,resolveList,stale};pending=service.handle('navigation.snapshot',{});await Promise.race([gate,pending]);log.push([step,true]);}
else if(step==='resolve-stale-list'){defer.resolveList(defer.stale);await run(step,()=>pending);defer=null;}
}
await service.close().catch(e=>log.push(['final-close',capture(e)]));out.push({owner:'service',name:c.name,trace:log});}
writeFileSync('independent-k021-c001/worker3-service-source.json',JSON.stringify(out,null,2));console.log('source service cases',out.length);
