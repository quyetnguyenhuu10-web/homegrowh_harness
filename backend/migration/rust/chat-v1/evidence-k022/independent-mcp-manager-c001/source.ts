import {createMcpManager} from "../../../../../../lib/mcp-workspace/index.ts";
import {readFileSync,writeFileSync,mkdirSync,rmSync,existsSync,readdirSync,statSync} from "node:fs";
import {join} from "node:path";
const cases=JSON.parse(readFileSync("cases.json","utf8"));
const tree=(path:string):unknown[]=>readdirSync(path).sort().map(name=>{const p=join(path,name);return statSync(p).isDirectory()?{name,directory:tree(p)}:{name,bytes:Array.from(readFileSync(p))}});
for(const c of cases){
 const root=join("fixtures",c.id),path=join(root,"mcp.toml");
 if(existsSync(root))rmSync(root,{recursive:true});mkdirSync(root,{recursive:true});
 if(c.initial!==null)writeFileSync(path,c.initial);
 const trace:unknown[]=[],steps:unknown[]=[],before=tree(root);
 const replies=[...(c.replies??[])],closeReplies=[...(c.closeReplies??[])];
 let event:(v:any)=>void=()=>{}; let manager;let opened;
 const record=(v:any)=>trace.push(structuredClone(v));
 try{
 manager=await createMcpManager({path,endpoint:"fixture",executable:"fixture.exe",onCatalog(servers,revision){record({kind:"catalog",value:{revision,servers}});if(c.publishError)throw c.publishError},onError(error){record({kind:"error",error})}},{
 async startPeer(options){
 record({kind:"start"});event=options.onEvent;
 return {route:{endpoint:"fixture",address:"commands"},
 async request(method,fields){record({kind:"request",method,fields});const r=replies.shift()??{value:{connected:method==="connect"}};if(r.replaceWithDirectory){rmSync(path);mkdirSync(path)};if(r.error)throw r.error;return r.value},
 async close(){record({kind:"close"});const r=closeReplies.shift();if(r?.error)throw r.error}
 };
 }
 });
 opened={value:manager.route};
 }catch(error){opened={error}}
 if(manager)for(const step of c.steps){
 let outcome;
 try{let value;
 switch(step.op){case "list":value=await manager.list();break;case "create":value=await manager.create(step.server);break;case "connect":value=await manager.connect(step.id,step.selected);break;case "restore":await manager.restore();value=null;break;case "close":await manager.close();value=null;break;case "event":event(step.event);value=null;break}
 outcome={value};
 }catch(error){outcome={error}}
 steps.push({op:step.op,outcome,disk:tree(root),traceLength:trace.length});
 }
 console.log(JSON.stringify({id:c.id,opened,before,steps,trace,after:tree(root)}));
}

