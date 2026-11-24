import pathlib, hashlib, json, collections, subprocess
P=pathlib.Path
m=P('backend/migration/rust/chat-v1'); c=P('package/chat-workspace/rust')
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def read(p): return json.loads(p.read_text(encoding='utf-8-sig'))
def write(p,o): p.write_text(json.dumps(o,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
r=read(m/'registry-k020.json')
assert sha(m/'registry-k020.json')=='2f95984ab2e32f8d8412196718ad69050f72817c9ad87328dd2f80ebae0ca775'
assert sha(m/'target-lock-k020.json')=='77118dd1c7e7742871c0e3516f2aa942ce8641e6fa19e9f8b746bca1d558e6bf'
assert subprocess.check_output(['git','rev-parse','HEAD']).decode().strip()==r['source_revision']
known={
 'package/chat-workspace/src/backend/repository.public.ts':'244d8be0ffb75485fb6d815036df98b86463772d377593e7217411ed9e2a0158',
 'package/chat-workspace/src/backend/repository.permissions.ts':'d12cf0dfcb0f59946d1cff0419ee5a1b74090520a9fb5106fdec7cf254c8edc3',
 'package/native-file-lock/src/client.public.ts':'6e2ac3c6b84217c9185c2a4a054b43823b2b834c53db04ec29afe21dbeb34c98',
 'package/native-file-lock/src/types.ts':'8401d14c2cb51aedd41e0630fb8052a1bc749341dac81cf24c0c7bb982c9aa9b',
 'package/chat-workspace/src/backend/tool_dispatch_policy.public.ts':'132cbc31ad63dc64db8360fc3d9443689e148e2a77bea955c3f1805b0e75d87d',
 'plugins/chat-workspace/scripts/workspace-backend-service.mjs':'bdba8da8660ee9bb0b44d75a068cfac9c7f1dcdb37a483c3c997378e6c696274',
 'package/chat-client/src/intervention.public.ts':'033b83575423f2a29b04f5c7c463382ce6d0f881393274b0673c53fef9183acc',
 'package/desktop_protocol/src/protocol.contract.ts':'ffa7b39ed4793147c182de08770d5ad3bcdff8ceb526d9be239045f419bc26e0',
 'package/desktop_protocol/src/protocol.public.ts':'27c67df1d7a140e63d9276274bfa3515de70062e0dcea2ff13d7aed6dc738998',
 'package/chat-workspace/tests/repository-split.node.mjs':'e9e24627d1e2db9f2357ba26955fd86c5eb2dd5a2ab45802f0ebbb6d542e58fe',
 'package/chat-workspace/tests/repository-read-race.test.ts':'d0b83d3dae44ae20e6cd5d78554e2d16da2ccab7b896c904fd720d716a5ed27c',
 'package/chat-workspace/tests/tool-policy-single-repository-owner.test.ts':'1778e25df7b940f3bfd6f7ab7dc20c920b1ea022ae6d4b9f4c9f4d6bea72e91c',
 'backend/tests/workspace-model-identity-routing.test.mjs':'fd354732029466acf6bf4efb69de112f6270f71f5a71fa302b58dc941dba5d1d',
 'backend/tests/workspace-permission-routing.test.mjs':'de8c27c26a1fa06c0323f1efaeef315565c60dfccf8e3e47b4622c95ce0d3afc'}
for p,h in known.items(): assert sha(P(p))==h,p
extra=['plugins/chat-workspace/scripts/chat-terminal-logs.mjs','plugins/chat-workspace/scripts/workspace-endpoint-cli.mjs','package/chat-client/src/send.public.ts','package/native-file-lock/src/error.ts','package/chat-workspace/tests/installed-file-lock.test.mjs']
for p in extra: known[p]=sha(P(p))
subprocess.check_call(['git','diff','--exit-code','HEAD','--',*known])
knowledge=['public-knowledge/'+x+'.md' for x in ['repository-store','repository-permission-owner','workspace-service','tool-dispatch-policy','terminal-log-directory']]
knowledge+=['dependency-knowledge/'+x+'.md' for x in ['native-file-lock-transport','mcp-attachment-text','intervention-queue']]
knowledge+=['dependency-rust-map-k010.md','dependency-replacement-index-k010.json','target-dag-k010.json','registry-k020.json','batch-k020.md']
inputs=known|{(m/p).as_posix():sha(m/p) for p in knowledge}
write(m/'batch-lock-k021.json',{'id':'CHAT-K021-BATCH-INPUT','revision':r['source_revision'],'source_and_knowledge_sha256':inputs,'prior_registry_sha256':sha(m/'registry-k020.json')})
b='src/backend/'; d='src/dependencies/'
new=[b+x+'.rs' for x in ['repository_store','repository_permission_owner','terminal_log_directory','send_model','send_coordinator','workspace_service','tool_dispatch_policy']]+[d+x+'.rs' for x in ['native_file_lock','mcp_attachment_text','intervention_queue']]
target={p:sha(c/p) for p in r['target_sha256']}
for p in new+['tests/native_file_lock.rs']: target[p]=sha(c/p)
assert len(target)==60
changed={p for p,h in target.items() if r['target_sha256'].get(p)!=h}
assert changed==set(new+['tests/native_file_lock.rs',b+'mod.rs',d+'mod.rs']),changed
write(m/'target-lock-k021.json',{'id':'CHAT-K021-CANDIDATE','revision':r['source_revision'],'target_sha256':target})
dag=read(m/'dependency-graph-k020.json')
common=[d+'error_contract/mod.rs',d+'json_wire/mod.rs']
deps={
 b+'repository_store.rs':common+[b+'model_catalog.rs'],
 b+'repository_permission_owner.rs':common+[b+'repository_store.rs',d+'native_file_lock.rs'],
 b+'terminal_log_directory.rs':[common[0],b+'repository_store.rs'],
 b+'send_model.rs':common+[b+x+'.rs' for x in ['local_config','model_catalog','presentation','repository_store','terminal_log_directory']]+[d+'mcp_attachment_text.rs',d+'session_static_config.rs'],
 b+'send_coordinator.rs':common+[b+x+'.rs' for x in ['local_config','model_catalog','presentation','repository_store','root_endpoint_client','send_model']],
 b+'workspace_service.rs':common+[b+x+'.rs' for x in ['local_config','model_catalog','navigation_catalog','navigation_state','permission_catalog','presentation','repository_permission_owner','repository_store','root_endpoint_client','storage_ready','vendor_conversation_query']],
 b+'tool_dispatch_policy.rs':common+[b+'repository_permission_owner.rs',b+'repository_store.rs'],
 d+'native_file_lock.rs':common,
 d+'mcp_attachment_text.rs':[common[1]],
 d+'intervention_queue.rs':common}
edges={(x['from'],x['to']) for x in dag['edges']}
for p,ds in deps.items():
    edges.add((P(p).parent.as_posix()+'/mod.rs',p))
    edges.update((p,q) for q in ds)
nodes=sorted(set(dag['nodes']+new))
assert all(x in nodes and y in nodes for x,y in edges)
indeg=collections.Counter(y for x,y in edges);todo=sorted(x for x in nodes if indeg[x]==0);order=[]
while todo:
    x=todo.pop(0);order.append(x)
    for y in sorted(y for a,y in edges if a==x):
        indeg[y]-=1
        if indeg[y]==0: todo.append(y)
assert len(order)==len(nodes)
dag.update(nodes=nodes,edges=[{'from':x,'to':y} for x,y in sorted(edges)],topological_order=order,cycles=0)
write(m/'dependency-graph-k021.json',dag)
print('TARGET',len(target),'INPUT',len(inputs),'DAG',len(nodes),len(edges),'NEW_MODULE_LINES',sum(len((c/p).read_text(encoding='utf-8').splitlines()) for p in new))
print('TARGET_LOCK_SHA256',sha(m/'target-lock-k021.json'))
