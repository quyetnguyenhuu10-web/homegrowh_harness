// K010: explicit Chat-local symbol replacements. K008/K009 remain frozen
// historical source evidence, not current architectural guidance.
// Run from the repository root with Node; this is a migration tool only.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const base = "backend/migration/rust/chat-v1/";
const target = "package/chat-workspace/rust/";
const read = path => readFileSync(path);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const load = path => JSON.parse(read(base + path));
const old = load("dependency-replacement-index-k008.json");
const graph = load("dependency-closure-k008.json");
const publics = load("public-knowledge-index.json").publics;
const revision = execFileSync("git", ["rev-parse", "HEAD"], {encoding:"utf8"}).trim();
if (revision !== old.source_revision) throw Error("Source revision changed: reconcile K008 before regenerating K010");
const files = new Map(old.nodes.map(n => {
  const bytes = read(n.id);
  if (sha(bytes) !== n.sha256) throw Error("Stale source node: " + n.id);
  return [n.id, bytes.toString("utf8").split(/\r?\n/)];
}));
const recordByName = new Map(old.records.map(r => [r.path.split("/").at(-1).replace(/\.md$/, ""), r]));
for (const record of old.records) {
  if (sha(read(record.path)) !== record.sha256) throw Error("Stale dossier: " + record.path);
}
const bySpecifier = new Map(old.package_decisions.map(x => [x.specifier,x]));
const rows = [];
const internal = "PORT_INTERNAL";
const remove = "REMOVE";
const unknown = "UNKNOWN";
const data = "KEEP_CANONICAL_DATA";
const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
function add(specifier, dossier, module, symbols, contract, disposition = internal, extra = {}) {
  const p = bySpecifier.get(specifier);
  const r = recordByName.get(dossier);
  if (!p || !r) throw Error("Missing provenance: " + specifier + " " + dossier);
  const owner = read(r.path).toString("utf8").split(/\r?\n/)[0].replace(/^#\s*/,"");
  for (const symbol of symbols) {
    const lookup = extra.lookup?.[symbol] ?? symbol;
    const pattern = new RegExp(esc(lookup).replaceAll("\\.", "\\s*\\.\\s*"));
    const exactCall = new RegExp(esc(lookup).replaceAll("\\.", "\\s*\\.\\s*")+"\\s*\\(");
    const direct = [];
    const references = [];
    const closure = new Set([...p.callers, ...p.module_closure, ...(extra.callers ?? [])]);
    for (const path of closure) {
      const lines = files.get(path);
      if (!lines) continue;
      lines.forEach((line,i) => {
        if (!pattern.test(line)) return;
        const ref = {path,line:i+1,source_sha256:old.nodes.find(n=>n.id===path).sha256,
          public_candidates:publics.filter(o=>o.primary_source.path===path).map(o=>o.id),
          excerpt:line.trim().slice(0,300)};
        references.push(ref);
        if (exactCall.test(line) && !/^\s*(import|export|function|type|interface)\b/.test(line)) direct.push(ref);
      });
    }
    rows.push({
      id:specifier+"::"+symbol, original_dependency:specifier, public_owner:owner,
      used_symbol:symbol, disposition, contract,
      rust_destination:module ? target+module : null,
      source_entry:{path:p.source,sha256:p.source_sha256},
      dossier:{path:r.path,sha256:r.sha256},
      source_read_map:r.source_references,
      package_caller_files:p.callers, direct_call_candidates:direct, symbol_references:references,
      caller_status: direct.length ? "STATIC_CALL_SITE_OBSERVED_REVIEW_OWNER" : "READ_DOSSIER_OR_RESOLVE_INDIRECT_RECEIVER",
      tests:r.source_references.filter(x=>/\btests?\b|\.test\./.test(x.path)),
      evidence_status:extra.evidence ?? "K008_SOURCE_SURVEY_ONLY_GATES_NOT_INHERITED",
    });
  }
}

add("@hh/error-contract","hh-error-contract","src/dependencies/error_contract/mod.rs",["is_hh_error","normalize_error"],"Exact six-field recursive wire; preserve existing error and open data; capture actual Rust/OS causes, no fake JS stack.",internal,{evidence:"P01A narrow HHError wire implemented; independent dependency G3/G5 not run"});
add("@hh/error-contract","hh-error-contract",null,["encodeValue"],"Existing incoming diagnostic tags remain opaque JSON data; JS arbitrary object/accessor/function introspection has no Rust runtime caller.",remove);
add("@hh/desktop-protocol","desktop-protocol","src/dependencies/desktop_protocol/mod.rs",["isRequest","isRenderItem","object","error","filesystemModes","isTextAppearance","encodeWire","decodeWire"],"Renderer/host wire and validators; UTF-8 JSON, decimal BigInt and byte tag; not CBOR.");
add("@hh/conversation-timeline","timeline-window","src/dependencies/timeline/mod.rs",["createTimelineWindow"],"Window identity, paging/trim bounds, view lifecycle.");
add("@hh/conversation-timeline","text-transcript","src/dependencies/transcript/mod.rs",["createTextTranscript"],"Ordered fragments, stable row identity and transcript lifecycle.");
add("@hh/conversation-timeline","conversation-timeline-excluded",null,["createConversationTimeline"],"No reachable physical Chat backend caller; keep other consumers outside migration.",remove);
add("@hh/native-file-lock","native-file-lock-transport","src/dependencies/native_file_lock/mod.rs",["createNativeFileLockClient","isFileLockContention","open","read","write","commit","restore","close"],"Actual native lease, JSONL command/result, lock contention fail-fast; Native owns OS lock.",internal,{callers:["package/chat-workspace/src/backend/repository.permissions.ts","plugins/chat-workspace/scripts/workspace-backend-service.mjs"]});
add("@hh/message-hub/channel","message-hub-channel","src/dependencies/message_hub/mod.rs",["HubChannel.own","HubChannel.connect","register","send","receive","close"],"Independent IPC client only; canonical addressed native framing, separate accepted/delivered/application/durable receipts; cancel and real EOF.",internal,{callers:["package/chat-workspace/internal/session/src/terminal_delta.shared_leaf.ts","package/chat-workspace/src/backend/terminal_native_owner.public.ts","plugins/chat-workspace/scripts/chat-mcp-peer.mjs"]});
add("@hh/mcp-workspace","mcp-manager","src/dependencies/mcp/manager.rs",["createMcpManager"],"Chat management/config/catalog owner, peer runtime injected; do not duplicate Native execution.");
add("@hh/mcp-workspace","mcp-error","src/dependencies/mcp/error.rs",["mcpError"],"Original desktop_mcp validation envelope, preserve nested causes.");
add("@hh/mcp-workspace","mcp-store-read","src/dependencies/mcp/store_read.rs",["readMcpConfig"],"Read actual TOML config with original bounds/defaults.");
add("@hh/mcp-workspace","mcp-store-write","src/dependencies/mcp/store_write.rs",["writeMcpConfig"],"Atomic update/restore and real file ownership.");
add("@hh/mcp-workspace","mcp-entry","src/dependencies/mcp/entry.rs",["createMcpEntry"],"Entry lifecycle and peer state, retain original validation.");
add("@hh/mcp-workspace","mcp-catalog-items","src/dependencies/mcp/catalog.rs",["mcpItems"],"Stable catalog schema, identity and ordering.");
add("@hh/mcp-workspace","mcp-validation","src/dependencies/mcp/validation.rs",["validateLocal"],"Canonical schema dialect and original diagnostics.");
add("@hh/tool-presentation-dispatcher","tool-presentation-dispatcher","src/dependencies/tool_presentation/mod.rs",["createToolPresentationDispatcher","toolRowId"],"Actual ordered tool events, stable ID and lifecycle projection.");
add("@hh/parse-token","parse-token","src/dependencies/parse_token/mod.rs",["createTokenDeltaParser"],"Interpret canonical streaming token DSL; preserve parser state and exact boundaries.");
add("@hh/file-change-ledger","file-change-ledger","src/dependencies/file_change_ledger/ledger.rs",["createFileChangeLedger"],"Register and settle actual native per-file outcomes; no aggregate success inference.");
add("@hh/file-change-ledger","file-undo-planner","src/dependencies/file_change_ledger/undo.rs",["planInverseEdits","applyUndoResult"],"Inverse plan and settlement from actual native edit receipt.");
add("@hh/desktop-session","desktop-session-terminal-inbox","src/dependencies/terminal_inbox/mod.rs",["createTerminalDeltaInbox","terminal_delta.shared_leaf","worker mailbox"],"Ordered stream, worker ownership, read/ack frontier, real shutdown receipt; repair quiet-window polling.",internal,{lookup:{"terminal_delta.shared_leaf":"terminal_delta.shared_leaf","worker mailbox":"postMessage"},callers:["package/chat-workspace/internal/session/src/terminal_delta.worker.ts"]});
add("@hh/desktop-session","session-runtime-exclusions",null,["createSessionApi"],"Legacy combined Host/Session not a physical Chat caller.",remove);
add("@hh/chat-client/intervention","intervention-queue","src/dependencies/intervention/mod.rs",["createInterventionQueue"],"Admission, confirmation identity, actual input inclusion proof and FIFO Next Send.");
add("@hh/chat-client/send","mcp-attachment-text","src/dependencies/mcp/attachment.rs",["attachMcpReferences"],"Pure canonical MCP attachment text format.");
add("@hh/chat-client/send","mcp-attachment-text",null,["createChatSendOwner"],"Renderer send ownership remains external to Chat backend.",remove);
add("@hh/tool-status","tool-status-parser","src/dependencies/tool_status/parser.rs",["createToolStatusParser","object","uint64","getAt","json_failure"],"Canonical DSL interpreter, exact uint64, missing/null distinction and JSON failure semantics.");
add("@hh/tool-status","retry-parser","src/dependencies/tool_status/retry.rs",["parseRetryEvent"],"Interpret original retry event; no autonomous retries.");
add("@hh/tool-status","tool-lifecycle","src/dependencies/tool_status/lifecycle.rs",["stepLifecycle"],"Deterministic reducer of actual tool events and identities.");
add("@hh/tool-status/tool_status.json","tool-status-parser","assets/tool_status.json",["tool_status.json"],"Canonical DSL data, single versioned provenance; copy/package exact data only, no TS interpreter.",data);
add("@hh/parse-token/token.json","parse-token","assets/token.json",["token.json"],"Canonical token profiles and transitions, exact bytes/provenance.",data);
add("@hh/session-runtime-v2","session-model-catalog","src/dependencies/model_config/catalog.rs",["invokeSessionModel:list_models","invokeSessionModel:get_active_model"],"Only actual model catalog and active selection operations; preserve Session API error semantics.",internal,{lookup:{"invokeSessionModel:list_models":"list_models","invokeSessionModel:get_active_model":"get_active_model"},callers:["package/chat-workspace/src/backend/legacy_model.public.ts","plugins/chat-workspace/scripts/workspace-backend-service.mjs"]});
add("@hh/session-runtime-v2","session-static-config","src/dependencies/model_config/static_config.rs",["invokeSessionRuntime:map_static_config"],"Map provider/protocol, tool definitions and model options; omit private runtime paths from Root HTTP payload.",internal,{lookup:{"invokeSessionRuntime:map_static_config":"map_static_config"}});
add("@hh/session-runtime-v2","session-model-catalog",null,["generic cachedInvoke"],"Resolve actual dynamic operation name/consumer before adding any extra capability.",unknown,{lookup:{"generic cachedInvoke":"cachedInvoke"},callers:["package/chat-workspace/src/backend/legacy_model.public.ts"]});
add("@hh/session-runtime-v2","session-runtime-exclusions",null,["RuntimeHost","Native Session registration","provider execution","Root history projection","Root credential ownership","Root durable events"],"Root/Native external authority; never implement these in Chat.",remove);

if (new Set(rows.map(r=>r.id)).size !== rows.length) throw Error("Duplicate symbol row");
if (new Set(rows.map(r=>r.original_dependency)).size !== bySpecifier.size) throw Error("Unmapped dependency package");
if (rows.some(r=>r.rust_destination && !r.rust_destination.startsWith(target))) throw Error("Forbidden target path");
const result = {
  record_id:"CHAT-V1-K010-SYMBOL-REPLACEMENT",
  status:"ACTIVE_POLICY_AND_STATIC_SYMBOL_MAP_NOT_RUNTIME_CERTIFICATION",
  source_revision:revision,
  supersedes:["K008 PORT_SHARED/Root reuse recommendations","K009 Root implementation follow-up outside Chat scope","p01a old backend/rust destination"],
  historic_pins:{replacement_index_sha256:sha(read(base+"dependency-replacement-index-k008.json")),graph_sha256:sha(read(base+"dependency-closure-k008.json"))},
  counts:{symbols:rows.length,packages:bySpecifier.size,source_nodes:files.size,source_edges:graph.edges.length,unresolved_caller_rows:rows.filter(r=>!r.direct_call_candidates.length&&r.disposition===internal).length},
  rows,
  native_boundaries:old.native_boundaries.map(x=>({...x,disposition:"KEEP_NATIVE_AUTHORITY",implementation_in_chat:false,zero_polling:"BLOCKED_UNTIL_ACTUAL_NATIVE_OWNER_REPAIR"})),
  external_protocols:[
    {owner:"Root",disposition:"KEEP_EXTERNAL_PROTOCOL",wire:"HTTP/SSE",target:target+"src/backend/root_endpoint_client.rs",implementation_dependency:false},
    {owner:"Native",disposition:"KEEP_EXTERNAL_PROTOCOL",wire:"canonical Native IPC/JSONL/CBOR per capability",implementation_dependency:false},
    {owner:"TS renderer",disposition:"KEEP_EXTERNAL_PROTOCOL",wire:"DesktopRequest/HostEvent UTF-8 JSON",implementation_dependency:false},
  ],
  canonical_data:old.canonical_data.map(x=>({...x,disposition:"KEEP_CANONICAL_DATA",implementation_dependency:false})),
  external_specifiers:old.external_specifiers,
  forbidden:["Root implementation/read-as-template/copy/shared extraction","internal path dependency outside Chat","Node/TS business logic sidecar or fallback","Root build prerequisite","Root private state","polling"],
  limitations:["Direct-call candidates are lexical source references, not dynamic reachability proofs; receiver method matches can be ambiguous. Read each independent dossier and reconcile source range before port.","Generic/dynamic or excluded paths are not auto-ported.","K009 Conversation Tool worktree still uncommitted; no baseline promotion.","New Desktop preference schema/service delta remains to be reconciled.","Only P01A has historical G3 PASS; each other dependency/Public needs its own gate decision."],
};
writeFileSync(base+"dependency-replacement-index-k010.json",JSON.stringify(result,null,2)+"\n");
console.log(JSON.stringify(result.counts));
