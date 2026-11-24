import pathlib,hashlib,json,re,subprocess,collections,tomllib
P=pathlib.Path
m=P('backend/migration/rust/chat-v1'); c=P('package/chat-workspace/rust')
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def write(p,o):p.write_text(json.dumps(o,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
prior=json.loads((m/'registry-k018.json').read_text(encoding='utf-8-sig'))
assert sha(m/'registry-k018.json')=='155b7e0ad4faf808971c4da89f06493a17cc91dde72264639272849512540588'
assert sha(m/'registry-k017.json')=='a43930ba482f42b60ea4880a7c7789f31b777d9ddd1d4cbcc2e3eb3428aa9e05'
target={p.relative_to(c).as_posix():sha(p) for p in sorted([c/'Cargo.lock',c/'Cargo.toml']+[p for d in ('src','tests','assets') for p in (c/d).rglob('*') if p.is_file()])}
changed=[dict(path=p,prior=prior['target_sha256'].get(p),current=h) for p,h in target.items() if prior['target_sha256'].get(p)!=h]
new=[x['path'] for x in changed if x['prior'] is None]
assert len(new)==10, new
assert set(prior['target_sha256'])<=set(target)
assert {x['path'] for x in changed if x['prior'] is not None}=={'Cargo.toml','Cargo.lock','src/backend/mod.rs','src/dependencies/mod.rs'}
source=['package/chat-workspace/src/backend/'+n for n in ['model_registry.ts','model_catalog_cache.ts','model_catalog.public.ts','legacy_model.public.ts','permission_catalog.public.ts','storage_ready.public.ts','repository.public.ts','repository.permissions.ts']]
source+=['package/chat-workspace/internal/session/src/session.workspace_access.ts','plugins/chat-workspace/scripts/chat-local-config.mjs','plugins/chat-workspace/scripts/workspace-backend-service.mjs','package/desktop_protocol/src/protocol.contract.ts']
source+=['lib/session-runtime-v2/src/'+n for n in ['session_api.public.ts','model_multimodal.ts','static_config.contract.ts','image_history.ts','error.shared_leaf.ts','commands.contract.ts']]
assert subprocess.run(['git','diff','--quiet','HEAD','--',*source]).returncode==0
knowledge=[m/'public-knowledge'/ (n+'.md') for n in ['model-registry','model-cache','model-catalog','legacy-model','permission-catalog','storage-ready','workspace-directory-validator','local-config']]
knowledge += [m/'dependency-knowledge'/ (n+'.md') for n in ['session-model-catalog','session-static-config','config-data-closure']]
knowledge += [m/n for n in ['dependency-rust-map-k010.md','dependency-replacement-index-k010.json','target-dag-k010.json','batch-k018.md']]
sourcepins={p.as_posix():sha(p) for p in [P(s) for s in source]+knowledge}
write(m/'batch-lock-k019.json',dict(id='CHAT-K019-BATCH-INPUT',revision=prior['source_revision'],source_and_knowledge_sha256=sourcepins,prior_registry_sha256=sha(m/'registry-k018.json')))
write(m/'target-lock-k019.json',dict(id='CHAT-K019-BATCH-CANDIDATE',revision=prior['source_revision'],target_sha256=target))
dag=prior['dag']; nodes=set(dag['nodes'])|set(new); edges={(e['from'],e['to']) for e in dag['edges']}
D='src/dependencies/';B='src/backend/';E=D+'error_contract/mod.rs';J=D+'json_wire/mod.rs'
for p in new:
    edges.add(((B if p.startswith(B) else D)+'mod.rs',p))
for p, deps in {
 'legacy_model':[E,J], 'local_config':[E,J], 'model_cache':[J], 'model_registry':[E,J], 'model_catalog':[E,J,B+'legacy_model.rs',B+'model_cache.rs',B+'model_registry.rs',D+'session_model_catalog.rs'], 'permission_catalog':[E,J], 'storage_ready':[E,J], 'workspace_directory_validator':[E,J]
}.items():
    edges.update((B+p+'.rs',d) for d in deps)
edges.update({(D+'session_model_catalog.rs',E),(D+'session_static_config.rs',E),(D+'session_static_config.rs',D+'session_model_catalog.rs')})
indegree=dict.fromkeys(nodes,0); adj=collections.defaultdict(list)
for a,b in sorted(edges):indegree[b]+=1;adj[a].append(b)
q=collections.deque(sorted(n for n in nodes if not indegree[n]));order=[]
while q:
    a=q.popleft();order.append(a)
    for b in adj[a]:
        indegree[b]-=1
        if not indegree[b]:q.append(b)
assert len(order)==len(nodes)
dag.update(nodes=sorted(nodes),edges=[{'from':a,'to':b} for a,b in sorted(edges)],topological_order=order,cycles=0,scope='Authored Rust module dependency edges (not runtime or full transitive third-party audit)')
write(m/'dependency-graph-k019.json',dag)
ev=m/'evidence-k019'
c1=P('../chat-batch-k018-c001'); c2=P('../chat-batch-k018-c002/independent-k018-c002')
for dest,src in [('k018-c001-diff.json',c1/'.k018-c001-diff.json'),('k018-c002-report.md',c2/'report.md'),('k018-c002-diff.json',c2/'diff.json')]:
    (ev/dest).write_bytes(src.read_bytes())
lock=tomllib.loads((c/'Cargo.lock').read_text())
packages=lock['package'];counts=collections.Counter('local' if not p.get('source') else 'registry' if p['source'].startswith('registry+') else 'other' for p in packages)
assert counts['local']==1 and counts['other']==0
lines=sum(len((c/p).read_text().splitlines()) for p in new)
print(json.dumps(dict(target_pins=len(target),input_pins=len(sourcepins),nodes=len(nodes),edges=len(edges),new_files=new,lines=lines,cargo_lock_counts=dict(counts),lock_sha=sha(m/'target-lock-k019.json')),indent=2))

