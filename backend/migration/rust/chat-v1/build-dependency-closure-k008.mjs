// Source-only graph expansion. No production bundle is emitted or executed.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {execFileSync} from "node:child_process";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"../../../..");
const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
const revision=git("rev-parse","HEAD");
if(revision!=="6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4")throw Error("Unexpected baseline");
const esbuild=createRequire(import.meta.url)(process.env.CHAT_GRAPH_ESBUILD||"D:/homegrowh_harness/host/desktop/node_modules/esbuild");
const sha=p=>crypto.createHash("sha256").update(fs.readFileSync(path.resolve(root,p))).digest("hex");
const tracked=new Set(git("ls-files").split(/\r?\n/));
const maps={
 "@hh/error-contract":["package/error_contract/src/error.public.ts","package/error_contract/package.json","package/error_contract/error.mjs + scripts/build.mjs canonical authored source"],
 "@hh/desktop-protocol":["package/desktop_protocol/src/protocol.public.ts","package/desktop_protocol/package.json","build-backend explicit alias"],
 "@hh/conversation-timeline":["package/conversation-timeline/src/index.ts","package/conversation-timeline/package.json","dist/index.js from src/index.ts"],
 "@hh/native-file-lock":["package/native-file-lock/src/index.ts","package/native-file-lock/package.json","dist/index.js from src/index.ts"],
 "@hh/message-hub/channel":["lib/message_hub/ts/channel.public.ts","lib/message_hub/package.json","explicit exports ./channel"],
 "@hh/mcp-workspace":["lib/mcp-workspace/index.ts","lib/mcp-workspace/package.json","dist/index.js from index.ts"],
 "@hh/tool-presentation-dispatcher":["package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts","package/chat-workspace/internal/tool_presentation/package.json","build-backend explicit alias"],
 "@hh/parse-token":["lib/parse-token/src/parse_token.public.ts","lib/parse-token/package.json","dist/parse_token.public.js from src"],
 "@hh/file-change-ledger":["package/file-change-ledger/src/index.ts","package/file-change-ledger/package.json","dist/index.js from src/index.ts"],
 "@hh/desktop-session":["package/chat-workspace/internal/session/src/session.public.ts","package/chat-workspace/internal/session/package.json","dist/session.public.js from src"],
 "@hh/chat-client/intervention":["package/chat-client/src/intervention.public.ts","package/chat-client/package.json","build-backend explicit alias"],
 "@hh/chat-client/send":["package/chat-client/src/send.public.ts","package/chat-client/package.json","exports ./send"],
 "@hh/tool-status":["lib/tool-status/src/tool_status.public.ts","lib/tool-status/package.json","dist/tool_status.public.js from src"],
 "@hh/tool-status/tool_status.json":["lib/tool-status/tool_status.json","lib/tool-status/package.json","build copies canonical JSON"],
 "@hh/parse-token/token.json":["lib/parse-token/src/token.json","lib/parse-token/package.json","build copies canonical JSON"],
 "@hh/session-runtime-v2":["lib/session-runtime-v2/src/index.ts","lib/session-runtime-v2/package.json","dist/index.js from src/index.ts"]
};
for(const [id,[src,pkg]] of Object.entries(maps)){
 if(!tracked.has(src)||!tracked.has(pkg))throw Error("Not tracked "+id);
}
const entries=["plugins/chat-workspace/scripts/workspace-backend-cli.mjs","package/chat-workspace/internal/session/src/terminal_delta.worker.ts"];
const aliases=[];
const result=await esbuild.build({absWorkingDir:root,entryPoints:entries,outdir:"__dependency_graph_only",write:false,bundle:true,platform:"node",format:"esm",target:"node24",treeShaking:true,metafile:true,logLevel:"silent",plugins:[{name:"canonical-repo-source",setup(build){
 build.onResolve({filter:/^@hh\//},args=>{
  const row=maps[args.path];if(!row)return {errors:[{text:"Unresolved internal specifier "+args.path+" from "+args.importer}]};
  aliases.push({importer:path.relative(root,args.importer).replaceAll("\\","/"),specifier:args.path,source:row[0]});
  return {path:path.resolve(root,row[0])};
 });
 build.onResolve({filter:/^[^./]/},args=>{if(path.isAbsolute(args.path))return;return {path:args.path,external:true}});
}}]});
const outputs=Object.entries(result.metafile.outputs);
const nodes=Object.entries(result.metafile.inputs).map(([id,v])=>({id,sha256:sha(id),bytes:v.bytes,emitted_bytes:outputs.reduce((n,[,o])=>n+(o.inputs[id]?.bytesInOutput||0),0),outputs:outputs.filter(([,o])=>o.inputs[id]?.bytesInOutput>0).map(([p])=>p)}));
const edges=Object.entries(result.metafile.inputs).flatMap(([from,v])=>v.imports.map(i=>({from,to:i.path,kind:i.kind,external:!!i.external,original:i.original??i.path})));
const ids=new Set(nodes.map(n=>n.id));
const visit=(entry)=>{const seen=new Set(),queue=[entry];while(queue.length){const n=queue.pop();if(seen.has(n))continue;seen.add(n);for(const e of edges)if(e.from===n&&!e.external)queue.push(e.to)}return [...seen].sort()};
const historical=JSON.parse(fs.readFileSync(path.join(here,"dependency_manifest.json"),"utf8"));
const prior=new Set(historical.nodes.map(n=>n.id));
const changed=nodes.filter(n=>!prior.has(n.id));
const external=[...new Set(edges.filter(e=>e.external).map(e=>e.to))].sort();
const cycles=[],done=new Set(),active=[];
function dfs(n){if(active.includes(n)){cycles.push([...active.slice(active.indexOf(n)),n]);return;}if(done.has(n))return;active.push(n);for(const e of edges)if(e.from===n&&!e.external)dfs(e.to);active.pop();done.add(n);}
for(const n of ids)dfs(n);
const manifest={record_id:"CHAT-DEPS-K008-STATIC",source_revision:revision,esbuild_version:esbuild.version,scope:"Desktop Chat backend and real terminal worker. Canonical authored TS/JS/JSON sources, not parent node_modules dist.",status:"STATIC_MODULE_GRAPH_NOT_SYMBOL_OR_RUNTIME_PROOF",entries,counts:{nodes:nodes.length,edges:edges.length,new_dependency_nodes:changed.length,nonzero_output_nodes:nodes.filter(n=>n.emitted_bytes>0).length,external_specifiers:external.length,cycles:cycles.length},nodes,edges,cycles,aliases:[...new Map(aliases.map(x=>[JSON.stringify(x),x])).values()],package_resolution:Object.entries(maps).map(([specifier,[source,package_json,basis]])=>({specifier,source,source_sha256:sha(source),package_json,package_sha256:sha(package_json),basis,callers:[...new Set(aliases.filter(a=>a.specifier===specifier).map(a=>a.importer))],module_closure:ids.has(source)?visit(source):[]})),external,entry_closures:entries.map(entry=>({entry,nodes:visit(entry)})),limitations:["Tree shaking is module-level output evidence only, NOT proof of actual function reachability or global side-effect absence.","Canonical aliases inferred from tracked package exports/build scripts; no claim installed artifact is identical.","Type-only imports, data-driven config files, dynamic imports, Worker URLs, process spawn and Native IPC require separate symbol/boundary maps.","No production build, tests, runtime execution or G2/G3 replay."]};
fs.writeFileSync(path.join(here,"dependency-closure-k008.json"),JSON.stringify(manifest,null,2)+"\n");
console.log(JSON.stringify({counts:manifest.counts,external,added:changed.map(x=>({id:x.id,emitted_bytes:x.emitted_bytes})),used_specifiers:manifest.package_resolution.filter(x=>x.callers.length).map(x=>x.specifier)},null,2));
