import {readMcpConfig,writeMcpConfig,createMcpEntry,mcpItems} from "../../../../../../lib/mcp-workspace/src/mcp_store.ts";
import {readFileSync,writeFileSync,mkdirSync,rmSync,existsSync,readdirSync,statSync} from "node:fs";
import {join} from "node:path";
const cases=JSON.parse(readFileSync("cases.json","utf8"));
function tree(path:string):unknown[] {
 return readdirSync(path).sort().map(name=>{
 const p=join(path,name);return statSync(p).isDirectory()?{name,directory:tree(p)}:{name,bytes:Array.from(readFileSync(p))};
 });
}
for(const c of cases){
 const root=join("fixtures",c.id);
 if(existsSync(root))rmSync(root,{recursive:true});
 mkdirSync(root,{recursive:true});
 const path=c.nested?join(root,"nested","mcp.toml"):join(root,"mcp.toml");
 if(c.directory)mkdirSync(path);
 if(typeof c.initial==="string")writeFileSync(path,c.initial);
 const before=tree(root);
 let outcome;
 try{
 let value;
 switch(c.op){
 case "create":value=createMcpEntry(c.input);break;
 case "read":value=await readMcpConfig(path);break;
 case "write":await writeMcpConfig(path,c.document);value=null;break;
 case "items":value=mcpItems(c.document,new Set(c.connected));break;
 }
 outcome={value};
 }catch(error){outcome={error};}
 console.log(JSON.stringify({id:c.id,outcome,before,after:tree(root)}));
}

