import pathlib,hashlib,json,collections,subprocess
P=pathlib.Path;m=P('backend/migration/rust/chat-v1');c=P('package/chat-workspace/rust')
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def read(p):return json.loads(p.read_text(encoding='utf-8-sig'))
def write(p,o):p.write_text(json.dumps(o,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
r=read(m/'registry-k019.json')
assert sha(m/'registry-k019.json')=='b4ba9e6d26c563f54a67fb216827fcce1384d00a6953e1c8163bc0d7d414fef8'
assert sha(m/'registry-k018.json')=='155b7e0ad4faf808971c4da89f06493a17cc91dde72264639272849512540588'
assert subprocess.check_output(['git','rev-parse','HEAD']).decode().strip()==r['source_revision']
inputs=read(m/'batch-lock-k020.json')['source_and_knowledge_sha256']
assert len(inputs)==31 and all(sha(P(p))==h for p,h in inputs.items())
b='src/backend/';d='src/dependencies/'
new=[d+'tool_status_parser.rs',d+'tool_presentation_dispatcher.rs',b+'display_projection.rs',b+'presentation.rs']
target={p:sha(c/p) for p in r['target_sha256']}
for p in new+['assets/tool_status.json']:target[p]=sha(c/p)
assert len(target)==49
assert target['assets/tool_status.json']==inputs['lib/tool-status/tool_status.json']
changed={p for p,h in target.items() if r['target_sha256'].get(p)!=h}
assert changed==set(new+['assets/tool_status.json','Cargo.toml','Cargo.lock',b+'mod.rs',d+'mod.rs',b+'local_config.rs',d+'session_model_catalog.rs']),changed
write(m/'target-lock-k020.json',{'id':'CHAT-K020-CANDIDATE','revision':r['source_revision'],'target_sha256':target})
dag=read(m/'dependency-graph-k019.json')
deps={new[0]:[d+'error_contract/mod.rs',d+'json_wire/mod.rs'],new[1]:[d+'error_contract/mod.rs',d+'json_wire/mod.rs',d+'tool_lifecycle.rs',new[0]],new[2]:[d+'error_contract/mod.rs',d+'json_wire/mod.rs',d+'retry_parser.rs',d+'text_transcript.rs',new[1],new[0]],new[3]:[new[2],b+'root_endpoint_client.rs',d+'error_contract/mod.rs',d+'json_wire/mod.rs',d+'parse_token.rs',d+'text_transcript.rs',d+'tool_lifecycle.rs',new[1],new[0]]}
edges={(x['from'],x['to']) for x in dag['edges']}
for p,ds in deps.items():
    edges.add((str(P(p).parent).replace('\\','/')+'/mod.rs',p))
    edges.update((p,q) for q in ds)
nodes=sorted(set(dag['nodes']+new))
assert all(x in nodes and y in nodes for x,y in edges)
indeg=collections.Counter(y for x,y in edges);todo=sorted(x for x in nodes if indeg[x]==0);order=[]
while todo:
    x=todo.pop(0);order.append(x)
    for y in sorted(y for a,y in edges if a==x):
        indeg[y]-=1
        if indeg[y]==0:todo.append(y)
assert len(order)==len(nodes)
dag.update(nodes=nodes,edges=[{'from':x,'to':y} for x,y in sorted(edges)],topological_order=order,cycles=0)
dag['asset_edges'].append({'from':new[0],'to':'assets/tool_status.json','sha256':target['assets/tool_status.json']})
write(m/'dependency-graph-k020.json',dag)
print('target',len(target),'input',len(inputs),'nodes',len(nodes),'edges',len(edges),'new physical lines',sum(len((c/p).read_text(encoding='utf-8').splitlines()) for p in new))
print('target lock SHA256',sha(m/'target-lock-k020.json'))
