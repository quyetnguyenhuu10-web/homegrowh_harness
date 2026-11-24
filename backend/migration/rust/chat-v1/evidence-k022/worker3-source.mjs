import {registerHooks,createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdirSync,rmSync,renameSync,readdirSync,existsSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';import {pathToFileURL} from 'node:url';import {DatabaseSync} from 'node:sqlite';
const require=createRequire('D:/homegrowh_harness/package/chat-workspace/package.json');
const aliases={'@hh/native-file-lock':'package/native-file-lock/src/client.public.ts','@hh/error-contract':'package/error_contract/src/error.public.ts','@hh/desktop-protocol':'package/desktop_protocol/src/protocol.public.ts'};
const tomlURL=pathToFileURL(require.resolve('smol-toml')).href; registerHooks({resolve(s,c,next){if(aliases[s])return next(new URL('../'+aliases[s],import.meta.url).href,c);if(s==='smol-toml')return next(tomlURL,c);try{return next(s,c)}catch(e){if(s.startsWith('.')&&s.endsWith('.js'))return next(s.slice(0,-3)+'.ts',c);throw e}}});
const {createNativeFileLockClient}=await import('@hh/native-file-lock');
const {openWorkspaceRepositoryStore}=await import('../package/chat-workspace/src/backend/repository.public.ts');
const {resolveChatTerminalDirectory}=await import('../plugins/chat-workspace/scripts/chat-terminal-logs.mjs');
const exe=resolve('D:/homegrowh_harness/executable/homegrowth_harness.exe');
const base=resolve('independent-k021-c001/worker3-data');
const fixtures=JSON.parse(readFileSync('independent-k021-c001/worker3-fixtures.json','utf8'));
const results=[];const none={id:'none',network_access:'none',filesystem_access:'read_write'}, internet={id:'internet_client',network_access:'internet_client',filesystem_access:'read_write'}, choices=[none,internet];
const capture=e=>e instanceof Error?{native:Object.fromEntries(Object.getOwnPropertyNames(e).map(k=>[k,e[k]]))}:{error:e};
const run=async(log,key,fn)=>{try{const v=await fn();log.push([key,v===undefined?null:v]);return v}catch(e){log.push([key,capture(e)]);return undefined}};
function setup(owner,name){const p=join(base,owner,name);rmSync(p,{recursive:true,force:true});mkdirSync(p,{recursive:true});return p;}
const client=(path=exe)=>createNativeFileLockClient({executable:path,args:['--','file_lock'],source:'desktop_file_lock'});
for(const c of fixtures.native){const p=setup('native',c.name),file=join(p,'repo.json'),log=[];writeFileSync(file,'original');let lock;
try{
 if(c.name==='missing-file'){await run(log,'open-missing',async()=>{let h=await client().open(join(p,'missing.json'));await h.close();return true})}
 else if(c.name==='missing-executable'){await run(log,'open-missing-executable',async()=>{let h=await client(join(p,'missing.exe')).open(file);await h.close();return true})}
 else {lock=await client().open(file);log.push(['open',true]);for(const step of c.steps){
 if(step==='read')await run(log,step,()=>lock.read());
 else if(step.startsWith('write:'))await run(log,step,()=>lock.write(step.slice(6)));
 else if(step==='commit'||step==='restore'||step==='close')await run(log,step,()=>lock[step]());
 else if(step==='bytes')await run(log,step,()=>readFileSync(file,'utf8'));
 else if(step==='open-second')await run(log,step,async()=>{let h=await client().open(file);await h.close();return true});
 else if(step==='reopen')await run(log,step,async()=>{lock=await client().open(file);return true});
 else if(step.startsWith('parallel'))await run(log,step,()=>Promise.all([lock.write('first'),lock.read(),lock.write('second'),lock.read()]));
 }}
}finally{if(lock)await lock.close().catch(()=>{})}
results.push({owner:'native',name:c.name,trace:log});}
function files(root){return readdirSync(root,{withFileTypes:true}).map(e=>e.isDirectory()&&e.name.startsWith('.unlinked-')?'.unlinked-'+e.name.slice(10,-37):e.name).sort();}
for(const owner of ['repository','permission'])for(const c of fixtures[owner]){
 const p=setup(owner,c.name),root=join(p,'metadata'),repo=join(p,'source'),folder=join(p,'readonly'),log=[];mkdirSync(repo);mkdirSync(folder);
 let store=await openWorkspaceRepositoryStore({workspaceRoot:root,nativeExecutable:exe});let stage,lease;
 const file=id=>join(root,id,'repo.json'), model=id=>join(root,id,'model_active.json');
 try{for(const step of c.steps){const [op,id='chat',vendor]=step.split(':');await run(log,step,async()=>{
 switch(op){
 case 'link':return store.link(id,repo,vendor);
 case 'duplicate':return store.link(id,repo);
 case 'relative-repo':return store.link('relative','relative');
 case 'mkdir':return mkdirSync(join(root,id));
 case 'list':return store.list();
 case 'metadata':return store.metadata(id);
 case 'bytes':return readFileSync(file(id),'utf8');
 case 'schema':{let d=new DatabaseSync(join(root,'workspace.sqlite'));try{return {columns:d.prepare('PRAGMA table_info(repository_links)').all(),journal:d.prepare('PRAGMA journal_mode').get()}}finally{d.close()}}
 case 'close':return store.close();
 case 'reopen':store=await openWorkspaceRepositoryStore({workspaceRoot:root,nativeExecutable:exe});return true;
 case 'files':return files(root);
 case 'model-read':return store.readActiveModel(id);
 case 'model-write-low':return store.writeActiveModel(id,{model_id:'model-a',reasoning_effort:'low'});
 case 'model-write-none':return store.writeActiveModel(id,{model_id:'model-b'});
 case 'model-invalid':return store.writeActiveModel(id,{model_id:''});
 case 'model-malformed':return writeFileSync(model(id),'{');
 case 'model-bytes':return readFileSync(model(id),'utf8');
 case 'stage':stage=await store.stageUnlink(id);return {staged:existsSync(stage.stagedPath),original:existsSync(join(root,id))};
 case 'finalize-before-delete':return stage.finalize();
 case 'rollback':return stage.rollback();
 case 'unlink':return store.unlink(id);
 case 'rename-fixed-tombstone':return renameSync(join(root,id),join(root,'.unlinked-'+id+'-00000000-0000-0000-0000-000000000001'));
 case 'mkdir-fixed-tombstone':return mkdirSync(join(root,'.unlinked-'+id+'-00000000-0000-0000-0000-000000000002'));
 case 'rename-trim':return store.rename(id,'  Test title  ');
 case 'rename-blank':return store.rename(id,'  ');
 case 'rename-long':return store.rename(id,'x'.repeat(101));
 case 'overwrite-identity':{let d=JSON.parse(readFileSync(file(id),'utf8'));d.conversation_id='different';return writeFileSync(file(id),JSON.stringify(d));}
 case 'access':return store.readAccess(id,choices);
 case 'mode':return store.readFilesystemMode(id);
 case 'loopback':return store.readHostLoopback(id);
 case 'folders':return store.readReadOnlyFolders(id);
 case 'inspect':return store.inspectReadOnlyFolders(id);
 case 'save-network':return store.saveAccess(id,internet);
 case 'save-loopback':return store.saveHostLoopback(id,true);
 case 'acquire':lease=await store.acquireAccess(id,internet,true);return {network_access:lease.network_access,host_loopback:lease.host_loopback};
 case 'second-acquire':{let other=await store.acquireAccess(id,internet,true);await other.close();return true}
 case 'release':await lease.close();lease=undefined;return true;
 case 'acquire-wrong-network':{let h=await store.acquireAccess(id,internet,false);await h.close();return true}
 case 'acquire-wrong-loopback':{let h=await store.acquireAccess(id,none,true);await h.close();return true}
 case 'save-send':return store.saveSendPermissions(id,{access:internet,filesystemMode:'workspace_ro_ask',hostLoopback:true,readOnlyFolders:[folder]});
 case 'save-invalid-mode':return store.saveFilesystemMode(id,'bad');
 case 'save-folders':return store.saveReadOnlyFolders(id,[folder]);
 case 'save-duplicate':return store.saveReadOnlyFolders(id,[folder,folder]);
 case 'save-relative':return store.saveReadOnlyFolders(id,['relative']);
 case 'remove-folder':return rmSync(folder,{recursive:true});
 case 'prune':return store.pruneReadOnlyFolders(id);
 case 'overwrite-access':{let d=JSON.parse(readFileSync(file(id),'utf8'));d.repository.access='bad';return writeFileSync(file(id),JSON.stringify(d));}
 default:throw Error('unknown fixture step '+step)
 }});}}finally{if(lease)await lease.close().catch(()=>{});store.close();}
 results.push({owner,name:c.name,trace:log});
}
for(const c of fixtures.terminal){const p=setup('terminal',c.name),root=join(p,'metadata'),dir=join(root,'chat'),log=[];mkdirSync(root);
if(c.setup!=='missing')mkdirSync(dir);if(c.setup==='logs-directory')mkdirSync(join(dir,'terminal_logs'));if(c.setup==='logs-file')writeFileSync(join(dir,'terminal_logs'),'not a directory');
await run(log,'resolve',()=>resolveChatTerminalDirectory(root,c.id,{modelDirectory:c.model==='owned'?dir:join(p,'outside')}));
log.push(['logs-exists',existsSync(join(dir,'terminal_logs'))]);results.push({owner:'terminal',name:c.name,trace:log});}
writeFileSync('independent-k021-c001/worker3-source.json',JSON.stringify(results,null,2));console.log('source cases',results.length);
