import pathlib,hashlib,json,re,tomllib,collections,subprocess
P=pathlib.Path;m=P('backend/migration/rust/chat-v1');c=P('package/chat-workspace/rust');ev=m/'evidence-k020'
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def read(p):return json.loads(p.read_text(encoding='utf-8-sig'))
def write(p,o):p.write_text(json.dumps(o,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
r=read(m/'registry-k019.json')
assert sha(m/'registry-k019.json')=='b4ba9e6d26c563f54a67fb216827fcce1384d00a6953e1c8163bc0d7d414fef8'
lock=read(m/'target-lock-k020.json')['target_sha256'];inputs=read(m/'batch-lock-k020.json')['source_and_knowledge_sha256']
assert len(lock)==49 and len(inputs)==31
wt=P('../chat-batch-k020-c001')
for root in [P('.'),wt]:
    assert all(sha(root/c/p)==h for p,h in lock.items())
    assert all(sha(root/p)==h for p,h in inputs.items())
changes=[dict(path=p,prior=r['target_sha256'].get(p),current=h) for p,h in lock.items() if r['target_sha256'].get(p)!=h]
new=[x['path'] for x in changes if x['prior'] is None and x['path'].endswith('.rs')]
lines=sum(len((c/p).read_text(encoding='utf-8').splitlines()) for p in new)
dag=read(m/'dependency-graph-k020.json')
assert (len(dag['nodes']),len(dag['edges']),dag['cycles'])==(33,97,0)
def txt(p):
    b=p.read_bytes()
    return b.decode('utf-16') if b[:2] in (b'\xff\xfe',b'\xfe\xff') else b.decode('utf-8-sig',errors='replace')
log=ev/'cargo-test-joint-initial.stdout.txt'
passed=sum(map(int,re.findall(r'test result: ok\. (\d+) passed',txt(log))))
assert passed==122 and len(new)==4
ex=read(ev/'exits.json');assert all(ex[k]==0 for k in ['fmt','test','clippy','metadata_windows'])
def counts(pkgs):return dict(collections.Counter('local' if not p.get('source') else 'registry' if p['source'].startswith('registry+') else 'other' for p in pkgs))
lc=counts(tomllib.loads((c/'Cargo.lock').read_text())['package']);wc=counts(read(ev/'cargo-metadata-windows.json')['packages'])
assert lc=={'registry':181,'local':1} and wc=={'registry':159,'local':1}
r.update(record_id='CHAT-V1-K020',prior_registry={'path':'registry-k019.json','sha256':sha(m/'registry-k019.json')},target_sha256=lock,changed_files=changes,dag=dag)
r['validation']={'command':'cargo fmt --check; cargo test --locked --offline -j 1; cargo clippy --locked --offline --all-targets -j 1','exit':0,'passed':passed,'failed':0,'new_authored_tests':16,'new_owner_tests':14,'repair_tests':2,'log':{'path':log.relative_to(m).as_posix(),'sha256':sha(log)},'clippy':{'exit':0,'warnings':'present','path':'evidence-k020/clippy.stdout.txt','sha256':sha(ev/'clippy.stdout.txt')},'fmt':{'exit':0,'path':'evidence-k020/cargo-fmt.stdout.txt'},'note':'Authored suite only, not G5/G6'}
r['cargo_metadata']={'lock_registry':181,'lock_local':1,'lock_other':0,'manifest_lock_changed':True,'new_direct_registry_dependencies':['base64','sha2'],'full_offline_metadata':{'status':'NOT_RUN K020; prior K019 exit 101 uncached rsqlite-vfs v0.1.1'},'windows_filtered_metadata':{'exit':0,'platform':'x86_64-pc-windows-msvc','registry':159,'local':1,'other':0,'path':'evidence-k020/cargo-metadata-windows.json','sha256':sha(ev/'cargo-metadata-windows.json')}}
r['reverse_dependency_impact']=['Presentation composes existing RootEndpointClient, token/transcript, dispatcher and durable projection; actual service hooks and close admission remain','Dispatcher consumes canonical Tool Status and existing lifecycle; terminal peer receipt/ACK explicit','Display uses existing retry parser and stable tool-row IDs; prior rows and history are read-only ports','K019 actual target corrections limited to local_config and session_model_catalog; independent delta not certified']
r['audit']={'evidence':'batch-review-k020.md','third_party_full':'OPEN','Root':'external peer only; no Root source edge','production':'unchanged','authored_polling':'No authored polling identified in scoped review; SSE/Notify bounded waits; full reachable audit OPEN'}
r['batch_k020']={'state':'CANDIDATE_LOCKED','new_modules':new,'physical_lines_including_tests':lines,'new_authored_tests':16,'source_knowledge_pins':31,'target_pins':49,'g2_g3':'DEFERRED where missing evidence','g4':'AUTHORED_CANDIDATE_PASS','g5':'NOT_ACCEPTED; independent C001 snapshot prepared and requested','g6':'NOT_RUN','independent':{'worktree':'../chat-batch-k020-c001','branch':'rust-chat/batch-k020-c001','preflight_target_pins':49,'preflight_input_pins':31,'run_id':'1ae588f9-06ef-41ba-9a81-2f6c0b1e9253','status':'REQUESTED; result not available at lock'},'k019_disposition':{'C001_raw':'24/40 exact FAIL, 16 differences','report':'evidence-k020/k019-c001-report.md','sha256':sha(ev/'k019-c001-report.md'),'repairs':['four mixed-separator DTO cases','duplicate active ID data grouping','unsupported effort data'],'remaining':'ten raw diagnostic/cause/parser differences; no strict parity certification','independent_delta':'NOT_ACCEPTED','side_effect_observations_equal':14,'settings_observations_equal':15},'remaining_blockers':['Repository owner and service composition, actual admission and receipts','Independent K020 and K019 repair delta; remaining K019 diagnostic/cause differences, K018 cross-port order','JSON depth and UTF16 edge parity; TLS first-use independent delta','Presentation caller hooks and shutdown; reconnect/waiter and partial projection ordering','Native/terminal/MCP/file changes/undo, workspace service/CLI and renderer integration','Full reachable ZERO POLLING audit; G6 NOT_RUN']}
r['local_evidence_sha256']={p.relative_to(m).as_posix():sha(p) for p in [m/x for x in ['batch-k020.md','batch-lock-k020.json','target-lock-k020.json','test-request-batch-k020.md','batch-review-k020.md','dependency-graph-k020.json']]+[p for p in ev.iterdir() if p.is_file()]}
r['accepted_publics_added']=0;r['deleted_dossiers']=0;r['note']='K020 implementation-first substantial batch; preserve raw independent FAIL; no historical registry modification or certification without evidence.'
rp=m/'registry-k020.json';assert not rp.exists();write(rp,r);h=sha(rp)
old=(m/'HANDOFF.md').read_bytes()
intro=f'''# CHAT RUST — K020 implementation-first batch — 2026-11-24

K010 architecture authority; K018 implementation-first sequencing. Registry-k020.json SHA256 {h}; K019 b4ba9e6d26c563f54a67fb216827fcce1384d00a6953e1c8163bc0d7d414fef8 immutable. HEAD 6b47e41 unchanged; no production edits, commit or cutover. 49/49 target and 31/31 input pins verified in main and independent snapshot; 33 module nodes / 97 edges / 0 cycles. Four new Rust owners ({lines} physical lines including tests): tool_status_parser, tool_presentation_dispatcher, display_projection, presentation. Exact canonical tool_status.json; real RootEndpointClient adapter, SSE cursor and Notify barrier, native EOF distinct from durable receipt, explicit terminal receipts/ACK. No Root implementation or TS fallback. Caller hooks, admission and complete runtime integration open.

Joint authored tests 122/122, 16 new (14 owner, 2 repairs), fmt/clippy/Windows metadata exit 0, clippy warnings retained. Cargo lock 1 local/181 registry/0 other; Windows metadata 1 local/159 registry/0 other. K019 C001 strict 24/40 FAIL retained, four DTO path cases plus two error-data cases repaired; independent delta NOT_ACCEPTED, ten raw diagnostic/cause/parser differences remain. All 14 side effect and 15 settings observations matched in original scope. G2/G3 DEFERRED where missing, G5 independent K020 C001 snapshot requested, G6 NOT_RUN. Next ready substantial cluster repository owner/service composition according to DAG, then Native/terminal/MCP/files/renderer. Retain JSON depth/TLS and full reachable no-poll audit blockers. Earlier handoff historical.

'''
(m/'HANDOFF.md').write_bytes(intro.encode('utf-8')+old)
print('REGISTRY_SHA256',h,'TARGET',len(lock),'INPUT',len(inputs),'DAG',len(dag['nodes']),len(dag['edges']),'LINES',lines,'TESTS',passed)
