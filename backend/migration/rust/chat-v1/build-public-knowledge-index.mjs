// Static inventory and artifact provenance; no test execution or production edits.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../..");
const read = p => fs.readFileSync(path.join(root,p));
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
const fileHash = p => sha(read(p));
const json = p => JSON.parse(fs.readFileSync(path.join(here,p),"utf8"));
const git = (...args) => execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
const baseline = "6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4";
if(git("rev-parse","HEAD")!==baseline) throw new Error("Source revision changed; create new inventory revision");
const g=json("dependency_manifest.json");
const B="package/chat-workspace/src/backend/";
const P="plugins/chat-workspace/scripts/";
const S="package/chat-workspace/internal/session/src/";
const owners=[
 ["root-endpoint-client",P+"root-endpoint-client.mjs",["createRootEndpointClient"]],
 ["workspace-backend-cli",P+"workspace-backend-cli.mjs",["runWorkspaceBackendService"]],
 ["workspace-endpoint-cli",P+"workspace-endpoint-cli.mjs",["runEndpointWorkspace"]],
 ["workspace-service",P+"workspace-backend-service.mjs",["createWorkspaceBackendService"]],
 ["host-model-http",P+"chat-host-model-http.mjs",["openChatHostModelHttp"]],
 ["renderer-http",P+"chat-renderer-http.mjs",["createChatRendererHttp","rendererPrefix"]],
 ["local-config",P+"chat-local-config.mjs",["discoverChatAppRoot","resolveChatLocalConfig"]],
 ["conversation-views",P+"chat-conversation-views.mjs",["createChatConversationViews"]],
 ["navigation-state",P+"chat-navigation-state.mjs",["selectChatInitialConversation","openChatNavigationState"]],
 ["navigation-catalog",P+"chat-navigation-catalog.mjs",["composeChatNavigationCatalog"]],
 ["repository-store",B+"repository.public.ts",["readWorkspaceRepositoryConfig","openWorkspaceRepositoryStore"]],
 ["repository-permission-owner",B+"repository.permissions.ts",["createWorkspacePermissionOwner"]],
 ["permission-catalog",B+"permission_catalog.public.ts",["readWorkspacePermissionOptions"]],
 ["storage-ready",B+"storage_ready.public.ts",["requireWorkspaceStorageReady"],null,["requireWorkspaceCatalogMatch","requireSplitStorageReady"]],
 ["model-registry",B+"model_registry.ts",["createOwnedModelRegistry"]],
 ["model-cache",B+"model_catalog_cache.ts",["createCachedModelHandle"]],
 ["model-catalog",B+"model_catalog.public.ts",["createHostModels"]],
 ["legacy-model",B+"legacy_model.public.ts",["validateActiveModel"],null,["readActiveModel","writeActiveModel"]],
 ["fonts",B+"fonts.public.ts",["createFontHttpBackend"]],
 ["session-tool-executor",B+"session_tool_executor.public.ts",["createSessionToolExecutorOwner"]],
 ["tool-dispatch-policy",B+"tool_dispatch_policy.public.ts",["createWorkspaceToolPolicyOwner"]],
 ["terminal-log-directory",P+"chat-terminal-logs.mjs",["resolveChatTerminalDirectory"]],
 ["terminal-delta-pump",B+"terminal_native_owner.public.ts",["createChatTerminalDeltaPump"],"28–107; shared types/helpers 1–27"],
 ["terminal-reply-assembler",B+"terminal_native_owner.public.ts",["ChatTerminalReplyAssembler"],"110–140; shared types/helpers 1–27"],
 ["terminal-command",B+"terminal_native_owner.public.ts",["runChatTerminalCommand"],"147–end; shared types/helpers 1–27 and reply assembler"],
 ["terminal-delta-worker",S+"terminal_delta.worker.ts",["worker mailbox entrypoint (not an exported factory)"]],
 ["mcp-peer",P+"chat-mcp-peer.mjs",["startChatMcpPeer"]],
 ["presentation",B+"presentation.public.ts",["createWorkspacePresentationOwner"]],
 ["display-projection",B+"display_projection.public.ts",["createDisplayProjectionOwner"]],
 ["vendor-conversation-query","package/chat-workspace/lib/conversation_list/src/vendor_conversations.public.ts",["queryVendorConversations"]],
 ["file-undo",B+"file_undo.shared_leaf.ts",["createFileUndoOwner"]],
 ["file-changes",B+"file_changes_owner.public.ts",["createChatFileChangesOwner"]],
 ["workspace-directory-validator",S+"session.workspace_access.ts",["externalWorkspaceDirectory"]]
];
const boundary=[
 ["native-file-lock","package/native-file-lock/src/client.public.ts",["createNativeFileLockClient","isFileLockContention"],["package/native-file-lock/src/error.ts","package/native-file-lock/src/types.ts"]],
 ["desktop-protocol","package/desktop_protocol/src/protocol.public.ts",["isRequest","isRenderItem","encodeWire","decodeWire","object","error","filesystemModes","isTextAppearance","isConfirmDraftRequestId","HOST_ADDRESS","UI_ADDRESS","isChatUIProps","isChatUIAction","createVendorConversationTabTitle"],["package/desktop_protocol/src/chat_ui.ts","package/desktop_protocol/src/vendor_title.ts","package/desktop_protocol/src/protocol.contract.ts","package/desktop_protocol/src/chat_ui.contract.ts"]],
 ["paging-limits","package/chat-workspace/src/paging_limits.shared_leaf.ts",["PAGE_SIZE","MAX_RENDER_ROWS"],[]],
 ["viewport","package/conversation-timeline/src/viewport.public.ts",["createTimelineWindow"],["package/conversation-timeline/src/types.ts","package/conversation-timeline/src/error.ts"]],
 ["text-transcript","package/conversation-timeline/src/transcript.public.ts",["createTextTranscript"],["package/conversation-timeline/src/types.ts","package/conversation-timeline/src/error.ts"]]
];
const excluded=[
 ["legacy-catalog",B+"legacy_catalog.public.ts",["createCatalog","createLegacyWorkspaceCatalog"]],
 ["legacy-manager",B+"legacy_manager.public.ts",["createManagedConversationOwner","addRepo"]],
 ["link-transaction",B+"link_transaction.public.ts",["deleteIndexedConversationPair"]],
 ["model-registration",B+"model_registration.public.ts",["createExtensionModelRegistry"]],
 ["standalone-tool-dispatch",B+"tool_dispatch.public.ts",["exactRootEndpoint","NativeToolResident","createWorkspaceToolDispatcher","runWorkspaceToolDispatchService"]]
];
const nodeIds=new Set(g.nodes.map(n=>n.id));
const cover=new Set([...owners.map(x=>x[1]),...boundary.flatMap(x=>[x[1],...x[3]])]);
const uncovered=[...nodeIds].filter(p=>!cover.has(p));
if(uncovered.length) throw new Error("Uncovered local nodes: "+uncovered.join(","));
const corrected=g.nodes.map(n=>({...n,current_sha256:fileHash(n.id)}));
const changed=corrected.filter(n=>n.current_sha256!==n.source_sha256);
if(changed.some(n=>n.id!==P+"root-endpoint-client.mjs")) throw new Error("Unexpected source hash changes");
const baselineDiff=git("diff",g.source_revision,baseline,"--name-only").split(/\r?\n/);
function closure(p){
 const reached=new Set([p]), q=[p];
 while(q.length){const x=q.pop();for(const e of g.edges){if(e.from===x&&!e.external&&!reached.has(e.to)){reached.add(e.to);q.push(e.to)}}}
 return [...reached].sort();
}
const pin=p=>{
 const bytes=read(p); const src=bytes.toString("utf8");
 return {path:p,sha256:sha(bytes),bytes:bytes.length,lines:src.replace(/\r?\n$/,"").split(/\r?\n/).length};
};
const tracked=new Set(git("ls-files").split(/\r?\n/));
function citedFiles(doc){
 // Explicit fully-qualified repository paths in source-read/test maps.
 return [...new Set((doc.match(/(?:package|plugins|lib|backend|native|src|tests)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mjs|js|json|toml|cpp|hpp|h|rs|c|md|cmake|node\.mjs)/g)||[]).filter(p=>tracked.has(p)))].sort();
}
function record(kind,folder,row){
 const [id,p,exports,extra,inactive]=row;
 const packagePath=folder+"/"+id+".md";
 const full=path.join(here,packagePath);
 const exists=fs.existsSync(full);
 const text=exists?fs.readFileSync(full,"utf8"):"";
 const deps=closure(p);
 const explicit=kind==="shared-boundary"?extra:[];
 const refs=[...new Set([...deps,...explicit,...citedFiles(text)])].sort();
 const pins=refs.map(pin);
 const sources=pins.filter(x=>!/(?:^|\/)tests?\//.test(x.path));
 const testRefs=pins.filter(x=>/(?:^|\/)tests?\//.test(x.path));
 return {id:kind==="chat-owner"?"CHAT-PUB-"+id.toUpperCase():"CHAT-"+kind.toUpperCase()+"-"+id.toUpperCase(),
  owner_kind:kind,source_revision:baseline,primary_source:pin(p),
  primary_read_range:typeof extra==="string"?extra:"1–"+pin(p).lines,
  public_symbols:exports,inactive_symbols_in_desktop_scope:inactive||[],
  knowledge_path:packagePath,knowledge_sha256:exists?sha(fs.readFileSync(full)):null,knowledge_bytes:exists?fs.statSync(full).size:0,
  knowledge_status:!exists?"MISSING":kind==="excluded"?"SCOPE_EXCLUSION_SOURCE_OBSERVED":"SOURCE_EXTRACTED_NOT_VERIFIED",
  source_read_map:sources.map(x=>({...x,range:x.path===p?(typeof extra==="string"?extra:"1–"+x.lines):"module/reference; see dossier for exact consumed symbols"})),
  referenced_test_files:testRefs,test_status:"NOT RUN",
  local_module_closure:deps,closure_precision:"module-level conservative; exact owner slice and injected ports described in dossier",
  direct_import_edges:g.edges.filter(e=>e.from===p),
  direct_caller_edges:g.edges.filter(e=>!e.external&&e.to===p),
  external_import_edges:g.edges.filter(e=>e.external&&deps.includes(e.from)),
  behavioral_evidence:id==="root-endpoint-client"?"Historical G3 C002 47/47 PASS, 40/40 replay after source fix. No rerun; ZERO POLLING gate not certified.":null
 };
}
const pubs=owners.map(r=>record("chat-owner","public-knowledge",r));
const shared=boundary.map(r=>record("shared-boundary","boundary-knowledge",r));
const exclusions=excluded.map(r=>record("excluded","legacy-exclusions",r));
const missing=pubs.filter(x=>x.knowledge_status==="MISSING");
const seen=new Set(pubs.map(x=>x.knowledge_path));
if(seen.size!==pubs.length) throw new Error("Multiple owners share one dossier");
const extras=fs.readdirSync(path.join(here,"public-knowledge")).filter(x=>x.endsWith(".md")&&!seen.has("public-knowledge/"+x));
if(extras.length) throw new Error("Unindexed dossier "+extras.join(","));
const external=[...new Set(g.edges.filter(e=>e.external).map(e=>e.to))].sort().map(name=>({specifier:name,callers:[...new Set(g.edges.filter(e=>e.external&&e.to===name).map(e=>e.from))],status:name.startsWith("@hh/")?"SHARED_PACKAGE_CLOSURE_REQUIRES_OWN_CONTRACT_AND_PROOF":"SYSTEM_OR_THIRD_PARTY_BOUNDARY_REQUIRES_PORT_REVIEW"}));
const out={record_id:"CHAT-V1-PUBLIC-KNOWLEDGE-K007",source_revision:baseline,policy_sha256:fileHash("skill/public-contract-migration/SKILL.md"),scope:"Actual physical Desktop Chat backend plus terminal worker; not web/mobile/CLI, standalone tool-dispatch or Root Backend",status:missing.length?"PARTIAL_MISSING_PUBLICS":"ALL_IDENTIFIED_CHAT_OWNERS_HAVE_SOURCE_DOSSIER_NOT_VERIFIED",
 graph:{historical_manifest:"dependency_manifest.json",sha256:sha(fs.readFileSync(path.join(here,"dependency_manifest.json"))),revision:g.source_revision,nodes:g.nodes.length,edges:g.edges.length,changed_source_hashes:changed,baseline_diff_paths:baselineDiff,coverage:"Every local runtime-source node assigned; module-level graph is historical static esbuild import evidence, not complete dynamic call/bare-package closure.",uncovered_local_nodes:uncovered},
 counts:{identified_chat_owners:pubs.length,existing_chat_dossiers:pubs.length-missing.length,chat_dossier_bytes:pubs.reduce((n,x)=>n+x.knowledge_bytes,0),shared_boundary_records:shared.length,scope_exclusion_records:exclusions.length,external_bare_hh_specifiers:external.filter(x=>x.specifier.startsWith("@hh/")).length},
 missing:missing.map(x=>x.id),publics:pubs,shared_boundaries:shared,scope_exclusions:exclusions,external_boundaries:external,
 limitations:["No new G2/G3/G4 tests or runtime parity certification.","Static source-read record does not prove every contract or test sufficient.","Shared package implementation and Native OS closure remain open.","Main ed41906 preference wire delta needs explicit reconciliation before integration.","ZERO POLLING source violations recorded separately; historical evidence preserved, new policy not certified."]};
fs.writeFileSync(path.join(here,"public-knowledge-index.json"),JSON.stringify(out,null,2)+"\n");
console.log(JSON.stringify({status:out.status,counts:out.counts,missing:out.missing,uncovered_local_nodes:uncovered,changed_source_hashes:changed.map(x=>x.id)},null,2));
