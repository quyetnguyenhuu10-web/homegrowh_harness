// Target graph is a plan until each owner is verified. Run from repository root.
import fs from 'node:fs';
const base='backend/migration/rust/chat-v1/';
const root='package/chat-workspace/rust/';
const read=n=>JSON.parse(fs.readFileSync(base+n,'utf8'));
const pub=read('public-knowledge-index.json').publics;
const replacements=read('dependency-replacement-index-k010.json');
const owners=pub.map(p=>({id:p.id,source:p.primary_source,knowledge:p.knowledge_path,target:root+'src/backend/'+p.id.replace('CHAT-PUB-','').toLowerCase().replaceAll('-','_')+'.rs',status:p.id==='CHAT-PUB-ROOT-ENDPOINT-CLIENT'?'G4_CANDIDATE':'PROPOSED_NOT_PORTED'}));
for(const [id,slug] of [['CHAT-PUB-CONVERSATION-SEND-MESSAGE','conversation_send_message'],['CHAT-PUB-CONVERSATION-LIST','conversation_list']]) owners.push({id,target:root+'src/backend/'+slug+'.rs',knowledge:'public-knowledge/'+slug.replaceAll('_','-')+'-k009.md',status:'BLOCKED_REPAIR_BASELINE_UNCOMMITTED'});
const actual=[['src/lib.rs','src/backend/mod.rs'],['src/lib.rs','src/dependencies/mod.rs'],['src/backend/mod.rs','src/backend/root_endpoint_client.rs'],['src/dependencies/mod.rs','src/dependencies/error_contract/mod.rs'],['src/backend/root_endpoint_client.rs','src/dependencies/error_contract/mod.rs'],['src/backend/root_endpoint_client.rs','src/backend/root_endpoint_client/http1.rs']].map(([from,to])=>({from:root+from,to:root+to}));
const nodes=[...new Set(actual.flatMap(e=>[e.from,e.to]))];
for(const n of nodes) if(!fs.existsSync(n))throw Error('Missing implemented node '+n);
const visiting=new Set(),done=new Set();
function visit(n){if(visiting.has(n))throw Error('Cycle '+n);if(done.has(n))return;visiting.add(n);for(const e of actual.filter(e=>e.from===n))visit(e.to);visiting.delete(n);done.add(n);}
nodes.forEach(visit);
const planned=[];
for(const row of replacements.rows.filter(r=>r.rust_destination)){for(const p of pub.filter(p=>row.package_caller_files.includes(p.primary_source.path))){const from=owners.find(o=>o.id===p.id).target;planned.push({from,to:row.rust_destination,symbol:row.id,status:'SOURCE_CALLER_CANDIDATE_REVIEW_BEFORE_PORT'});}}
const output={record_id:'CHAT-V1-K010-TARGET-DAG',source_revision:replacements.source_revision,implemented:{nodes,edges:actual,cycles:0,scope:'current authored Rust module graph; Cargo closure checked separately'},planned_owners:owners,planned_dependency_modules:[...new Set(replacements.rows.map(r=>r.rust_destination).filter(Boolean))],planned_candidate_edges:planned,planned_order:['contracts/error/desktop wire/serialization','token/status/timeline/transcript/intervention/ledger/config','IPC/file-lock/MCP/terminal inbox','presentation and Chat public owners','Conversation Tools and process composition'],runtime_external_edges:[{from:'Chat',to:'Root',protocol:'HTTP/SSE only'},{from:'Chat',to:'Native C++',protocol:'public IPC/JSONL/CBOR, per capability'},{from:'Renderer',to:'Chat',protocol:'public HTTP/SSE desktop wire'}],constraints:['No target source/build edge outside '+root,'No shared Root implementation or Root private state','No polling','No inferred completion or ACK'],limitations:['Planned edges are conservative package-caller mappings, not established symbol reachability or final DAG. Resolve receiver ambiguity, owner and actual edges before implementing each Public.','Only implemented subgraph is checked for cycles; full target DAG is pending.','Third Conversation Tool identity UNKNOWN.']};
for(const path of [...nodes,...owners.map(x=>x.target),...output.planned_dependency_modules,...planned.flatMap(e=>[e.from,e.to])])if(!path.startsWith(root))throw Error('Forbidden target path '+path);
fs.writeFileSync(base+'target-dag-k010.json',JSON.stringify(output,null,2)+'\n');
console.log(JSON.stringify({implemented_nodes:nodes.length,implemented_edges:actual.length,planned_owners:owners.length,planned_candidate_edges:planned.length}));
