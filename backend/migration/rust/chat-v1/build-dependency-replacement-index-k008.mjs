// Source survey index; no production build, tests or runtime launch.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"../../../..");
const git=(...a)=>execFileSync("git",a,{cwd:root,encoding:"utf8"}).trim();
const revision=git("rev-parse","HEAD");
if(revision!=="6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4")throw Error("Unexpected baseline");
const read=p=>fs.readFileSync(path.resolve(root,p));
const sha=b=>crypto.createHash("sha256").update(b).digest("hex");
const pin=p=>({path:p,sha256:sha(read(p)),bytes:read(p).length});
const tracked=new Set(git("ls-files").split(/\r?\n/));
const load=p=>JSON.parse(fs.readFileSync(path.join(here,p),"utf8").replace(/^\uFEFF/,""));
const g=load("dependency-closure-k008.json"),prev=load("public-knowledge-index.json");
for(const n of g.nodes)if(sha(read(n.id))!==n.sha256)throw Error("Source changed "+n.id);
const rows=[
 ["@hh/error-contract","PORT_SHARED","is_hh_error, normalize_error, encodeValue (indirect)","hh-error-contract"],
 ["@hh/desktop-protocol","PORT_BACKEND_WIRE_KEEP_TS_UI","isRequest, isRenderItem, object, error, filesystemModes, isTextAppearance, encodeWire, decodeWire","desktop-protocol"],
 ["@hh/conversation-timeline","PORT_USED_SYMBOLS","createTimelineWindow, createTextTranscript; createConversationTimeline excluded","timeline-window,text-transcript,conversation-timeline-excluded"],
 ["@hh/native-file-lock","PORT_CLIENT_KEEP_NATIVE","createNativeFileLockClient, isFileLockContention","native-file-lock-transport"],
 ["@hh/message-hub/channel","PORT_IPC_CLIENT_REPAIR_NATIVE","HubChannel.own/connect/register/send/receive/close and actual callers; no delivery inference","message-hub-channel,message-hub-native-client,message-hub-native-server"],
 ["@hh/mcp-workspace","PORT_MANAGER_KEEP_NATIVE_RPC","createMcpManager,mcpError; read/writeMcpConfig,createMcpEntry,mcpItems,validateLocal","mcp-manager,mcp-error,mcp-store-read,mcp-store-write,mcp-entry,mcp-catalog-items,mcp-validation,mcp-native-peer-adapter,mcp-native-runtime"],
 ["@hh/tool-presentation-dispatcher","PORT_OWNER","createToolPresentationDispatcher,toolRowId","tool-presentation-dispatcher"],
 ["@hh/parse-token","PORT_DSL_INTERPRETER","createTokenDeltaParser","parse-token"],
 ["@hh/file-change-ledger","PORT_SHARED","createFileChangeLedger,planInverseEdits,applyUndoResult","file-change-ledger,file-undo-planner"],
 ["@hh/desktop-session","PORT_INBOX_ONLY","createTerminalDeltaInbox, terminal_delta.shared_leaf, worker mailbox; createSessionApi excluded","desktop-session-terminal-inbox,session-runtime-exclusions"],
 ["@hh/chat-client/intervention","PORT_QUEUE","createInterventionQueue","intervention-queue"],
 ["@hh/chat-client/send","PORT_USED_SYMBOL_ONLY","attachMcpReferences; renderer createChatSendOwner excluded","mcp-attachment-text"],
 ["@hh/tool-status","PORT_DSL_AND_REDUCERS","createToolStatusParser,parseRetryEvent,stepLifecycle,object,uint64,getAt/helper paths; json_failure semantics","tool-status-parser,retry-parser,tool-lifecycle"],
 ["@hh/tool-status/tool_status.json","KEEP_CANONICAL_DATA","Tool Status DSL document","tool-status-parser,config-data-closure"],
 ["@hh/parse-token/token.json","KEEP_CANONICAL_DATA","Token DSL profiles document","parse-token,config-data-closure"],
 ["@hh/session-runtime-v2","PORT_CONFIG_ONLY_EXCLUDE_RUNTIME","invokeSessionModel(list_models,get_active_model), invokeSessionRuntime(map_static_config); generic cachedInvoke conditional; no Native Session owner","session-model-catalog,session-static-config,session-runtime-exclusions"]
];
const base=path.relative(root,here).replaceAll("\\","/");
const doc=id=>base+"/dependency-knowledge/"+id+".md";
const packages=g.package_resolution.map(p=>{
 const row=rows.find(x=>x[0]===p.specifier);
 if(!row)throw Error("Unmapped "+p.specifier);
 const docs=row[3].split(",").map(doc);
 for(const d of docs)if(!fs.existsSync(path.join(root,d)))throw Error("Missing dossier "+d);
 return {...p,decision:row[1],used_symbols:row[2],dossiers:docs.map(pin)};
});
const local=new Map();
for(const p of prev.publics)local.set(p.primary_source.path,[...(local.get(p.primary_source.path)||[]),p.knowledge_path]);
for(const p of prev.shared_boundaries){local.set(p.primary_source.path,[p.knowledge_path]);for(const s of p.source_read_map)if(!local.has(s.path))local.set(s.path,[p.knowledge_path]);}
const prefixes=[
 ["package/error_contract/src/","hh-error-contract"],
 ["package/conversation-timeline/src/","timeline-window,text-transcript,conversation-timeline-excluded"],
 ["package/native-file-lock/src/","native-file-lock-transport"],
 ["lib/message_hub/ts/","message-hub-channel,message-hub-native-client,message-hub-native-server"],
 ["lib/mcp-workspace/","mcp-manager,mcp-error,mcp-store-read,mcp-store-write,mcp-entry,mcp-catalog-items,mcp-validation,mcp-native-runtime"],
 ["package/chat-workspace/internal/tool_presentation/src/","tool-presentation-dispatcher"],
 ["lib/parse-token/","parse-token"],
 ["package/file-change-ledger/src/","file-change-ledger,file-undo-planner"],
 ["package/chat-client/src/","intervention-queue,mcp-attachment-text"],
 ["lib/tool-status/","tool-status-parser,retry-parser,tool-lifecycle"],
 ["lib/session-runtime-v2/src/","session-model-catalog,session-static-config,session-runtime-exclusions"],
 ["package/desktop_protocol/src/","desktop-protocol"],
 ["package/chat-workspace/internal/session/src/","desktop-session-terminal-inbox,session-runtime-exclusions"]
];
function disposition(p) {
 if(p.endsWith(".json"))return "KEEP_CANONICAL_DATA";
 if(p==="package/conversation-timeline/src/timeline.public.ts")return "EXCLUDE_DESKTOP_KEEP_OTHER_CONSUMERS";
 if(p==="package/desktop_protocol/src/chat_ui.ts"||p==="package/desktop_protocol/src/vendor_title.ts")return "KEEP_TS_UI_EXCLUDE_BACKEND_SYMBOLS";
 if(p.includes("lib/session-runtime-v2/src/")){
  if(/(?:commands|events|credential|session_current|history_policy|runtime\/|settings\.ts|uint64)/.test(p))return "EXCLUDE_SESSION_RUNTIME_OWNER_OR_LEAF_REVIEW";
  if(/(?:session_api.public.ts|image_history.ts)/.test(p))return "SPLIT_USED_CONFIG_SYMBOLS_FROM_RUNTIME";
 }
 if(p.includes("package/chat-workspace/internal/session/src/")){
  if(/(?:session\.validate|session\.codex_endpoint|retry_backoff|session\.previous_context)/.test(p))return "EXCLUDE_LEGACY_SESSION_HELPERS";
  if(p.endsWith("session.public.ts"))return "PORT_ONLY_TERMINAL_INBOX_EXPORT";
 }
 if(p.endsWith("send.public.ts"))return "PORT_ATTACH_MCP_REFERENCES_ONLY";
 if(p.endsWith("/index.ts")||p.endsWith("/channel.public.ts"))return "REEXPORT_NO_SEPARATE_RUNTIME_OWNER";
 return "PORT_USED_CONTRACT";
}
const nodes=g.nodes.map(n=>{
 const match=prefixes.find(([prefix])=>n.id.startsWith(prefix));
 const docs=[...(local.get(n.id)||[]).map(p=>base+"/"+p),...(match?match[1].split(",").map(doc):[])];
 if(!docs.length)throw Error("Unassigned runtime source "+n.id);
 return {...n,disposition:disposition(n.id),dossiers:[...new Set(docs)]};
});
const alias=new Map(packages.map(p=>[p.specifier,p.source]));
alias.set("@hh/desktop-protocol/types","package/desktop_protocol/src/protocol.contract.ts");
alias.set("@hh/desktop-protocol/chat-ui","package/desktop_protocol/src/chat_ui.contract.ts");
function resolveRef(from,ref) {
 if(alias.has(ref))return alias.get(ref);
 if(!ref.startsWith("."))return null;
 const raw=path.posix.normalize(path.posix.join(path.posix.dirname(from),ref));
 return [raw,raw.replace(/\.js$/,".ts"),raw.replace(/\.mjs$/,".mts"),raw+".ts",raw+"/index.ts"].find(x=>tracked.has(x))||null;
}
// Conservative explicit type declarations only; no assertion of full TS type checker resolution.
const typeEdges=[],typeMissing=[],scanned=new Set(),queue=nodes.map(n=>n.id);
while(queue.length){
 const from=queue.pop(); if(scanned.has(from))continue;scanned.add(from);
 if(!/\.(ts|tsx|mjs)$/.test(from))continue;
 const src=read(from).toString("utf8");
 for(const m of src.matchAll(/(?:^|\n)[ \t]*(?:import|export)\s+type\s+(?:\{[\s\S]*?\}|\*\s+as\s+\w+|[\w$]+)\s+from\s*["']([^"']+)["']/g)){
  const ref=m[1],to=resolveRef(from,ref),line=src.slice(0,m.index).split("\n").length+1;
  if(to){typeEdges.push({from,to,specifier:ref,line});queue.push(to);}
  else typeMissing.push({from,specifier:ref,line});
 }
}
const runtimeIds=new Set(nodes.map(n=>n.id));
const typeNodes=[...new Set(typeEdges.map(e=>e.to))].filter(p=>!runtimeIds.has(p)).map(pin);
const data=["configs/chat-workspace.toml","configs/runtimev2.toml","configs/settings.toml","configs/providers.toml","configs/model_protocol.json","COMPACTION.md","package/tools/src/tool_definitions.json","package/tools/src/tool_groups/standard.json","package/tools/src/tool_groups/computer_use.json","package/tools/src/tool_groups/extension.json","configs/mcp.toml"].map(p=>tracked.has(p)?{...pin(p),status:"TRACKED_DATA_PIN"}:{path:p,status:"OPTIONAL_OR_RUNTIME_LOCATOR_NOT_TRACKED"});
const native=[
 {role:"message_hub_server",caller:"HubChannel.own",sources:["lib/message_hub/executable/main.cpp","lib/message_hub/src/server.public.cpp","lib/message_hub/src/server.delivery.support_public.cpp"],docs:["message-hub-native-server"]},
 {role:"message_hub_client",caller:"HubChannel.connect/own",sources:["lib/message_hub/executable/client_cli.public.cpp","lib/message_hub/src/client.public.cpp","lib/message_hub/src/wire_frame.shared_leaf.cpp"],docs:["message-hub-channel","message-hub-native-client"]},
 {role:"file_lock",caller:"createNativeFileLockClient",sources:["lib/file_lock/executable/file_lock.cpp","lib/file_lock/src/locked_file.public.cpp","lib/file_lock/src/windows/native_open.cpp","lib/file_lock/src/linux/native_open.cpp"],docs:["native-file-lock-transport"]},
 {role:"mcp_client_runtime",caller:"startChatMcpPeer",sources:["package/mcp_runtime/src/run.public.cpp","package/mcp_runtime/src/run.rpc.support_public.cpp","lib/mcp-client/src/stdio_channel.cpp","lib/mcp-client/src/connection.public.cpp"],docs:["mcp-native-runtime","mcp-native-peer-adapter"]},
 {role:"session_tool_executor_v2",caller:"createSessionToolExecutorOwner",sources:["package/sessions_v2/executable/tool_executor/main.public.cpp","package/sessions_v2/src/tool/native_tool_executor.public.cpp","package/sessions_v2/src/tool/computer_resident.cpp"],docs:["native-session-tool-executor"]},
 {role:"terminal_runtime_v2",caller:"runChatTerminalCommand / Native executor TerminalBroker",sources:["package/sessions_v2/executable/terminal_runtime/main.cpp","package/sessions_v2/executable/terminal_runtime/delta_forwarder.cpp","package/sessions_v2/src/tool/terminal/broker.cpp","lib/terminal/src/terminal_pty.cpp"],docs:["native-terminal-runtime"]},
 {role:"edit_file",caller:"FileUndo.executeNative",sources:["package/file_edit_cli/src/main.cpp","lib/filesystems/src/fsystem/edit/edit.public.cpp"],docs:["native-edit-file"]}
].map(x=>({...x,disposition:"KEEP_EXTERNAL_AUTHORITY_REPAIR_POLLING_WHERE_FOUND",source_pins:x.sources.map(pin),dossiers:x.docs.map(doc),coverage:"source boundary only, not entire C++ closure"}));
const records=fs.readdirSync(path.join(here,"dependency-knowledge")).filter(p=>p.endsWith(".md")).sort().map(f=>{
 const p=base+"/dependency-knowledge/"+f;
 const txt=read(p).toString("utf8");
 const refs=[...new Set((txt.match(/(?:package|plugins|lib|backend|native|src|tests|configs)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mjs|js|json|toml|cpp|hpp|h|rs|c|md|py|cmake)/g)||[]).filter(p=>tracked.has(p)))].sort();
 return {...pin(p),source_references:refs.map(pin),status:"SOURCE_SURVEY_NOT_RUNTIME_CERTIFIED"};
});
const out={record_id:"CHAT-V1-DEPENDENCY-K008",source_revision:revision,status:"DEPENDENCY_MAP_PRESENT_SOURCE_ONLY_ARCHITECTURE_BLOCKED",graph_pin:pin(base+"/dependency-closure-k008.json"),prior_public_index:pin(base+"/public-knowledge-index.json"),counts:{...g.counts,repo_runtime_specifiers:packages.length,repo_packages:new Set(packages.map(p=>p.package_json)).size,explicit_type_edges:typeEdges.length,additional_type_reference_nodes:typeNodes.length,unresolved_type_references:typeMissing.length,dependency_records:records.length,dependency_record_bytes:records.reduce((n,x)=>n+x.bytes,0),native_roles:native.length},package_decisions:packages,nodes,type_reference_edges:typeEdges,additional_type_reference_nodes:typeNodes,unresolved_type_references:typeMissing,native_boundaries:native,native_build_pins:["CMakeLists.txt","src/app_dispatch.public.cpp"].map(pin),canonical_data:data,external_specifiers:g.external,external_replacement_record:doc("external-runtime-replacements"),records,limitations:["No new tests/build/gates or production edits. Map covers scoped static runtime module graph and explicit type references; not full dynamic or C++ transitive closure.","Package/node inclusion is not actual symbol usage; explicit dispositions and dossier source maps distinguish unused or owner-external code.","Native polling findings require actual peer changes or nonpolling adapter; no claim of runtime zero polling.","Root Rust primitives candidate only; no direct Chat dependency on Root business crate."]};
fs.writeFileSync(path.join(here,"dependency-replacement-index-k008.json"),JSON.stringify(out,null,2)+"\n");
console.log(JSON.stringify(out.counts,null,2));
console.log("Unresolved explicit type references",JSON.stringify(typeMissing));
