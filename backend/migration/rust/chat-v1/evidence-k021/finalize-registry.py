import pathlib,hashlib,json,re,tomllib,collections
P=pathlib.Path;m=P('backend/migration/rust/chat-v1');c=P('package/chat-workspace/rust');ev=m/'evidence-k021'
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def read(p):return json.loads(p.read_text(encoding='utf-8-sig'))
def write(p,o):p.write_text(json.dumps(o,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
def txt(p):
    b=p.read_bytes()
    return b.decode('utf-16') if b[:2] in (b'\xff\xfe',b'\xfe\xff') else b.decode('utf-8-sig',errors='replace')
r=read(m/'registry-k020.json')
assert sha(m/'registry-k020.json')=='2f95984ab2e32f8d8412196718ad69050f72817c9ad87328dd2f80ebae0ca775'
lock=read(m/'target-lock-k021.json')['target_sha256'];inputs=read(m/'batch-lock-k021.json')['source_and_knowledge_sha256']
assert len(lock)==60 and len(inputs)==32
wt=P('../chat-batch-k021-c001')
for root in [P('.'),wt]:
    assert all(sha(root/c/p)==h for p,h in lock.items())
    assert all(sha(root/p)==h for p,h in inputs.items())
changes=[dict(path=p,prior=r['target_sha256'].get(p),current=h) for p,h in lock.items() if r['target_sha256'].get(p)!=h]
new=[x['path'] for x in changes if x['prior'] is None and x['path'].startswith('src/')]
lines=sum(len((c/p).read_text(encoding='utf-8').splitlines()) for p in new)
dag=read(m/'dependency-graph-k021.json')
assert (len(dag['nodes']),len(dag['edges']),dag['cycles'])==(43,155,0)
log=ev/'cargo-test-joint.stdout.txt'; physical=ev/'native-file-lock-physical.stdout.txt'
passed=sum(map(int,re.findall(r'test result: ok\. (\d+) passed',txt(log))))
ignored=sum(map(int,re.findall(r'test result: ok\. \d+ passed; \d+ failed; (\d+) ignored',txt(log))))
assert passed==146 and ignored==1 and len(new)==10,(passed,ignored,len(new))
assert '1 passed; 0 failed; 0 ignored' in txt(physical)
ex=read(ev/'exits.json');assert all(ex[k]==0 for k in ['fmt','test','clippy','metadata_windows']),ex
def counts(pkgs):return dict(collections.Counter('local' if not p.get('source') else 'registry' if p['source'].startswith('registry+') else 'other' for p in pkgs))
lc=counts(tomllib.loads((c/'Cargo.lock').read_text())['package']);wc=counts(read(ev/'cargo-metadata-windows.json')['packages'])
assert lc=={'registry':181,'local':1} and wc=={'registry':159,'local':1}
r.update(record_id='CHAT-V1-K021',prior_registry={'path':'registry-k020.json','sha256':sha(m/'registry-k020.json')},target_sha256=lock,changed_files=changes,dag=dag)
r['validation']={'command':'cargo fmt --check; cargo test --locked --offline -j 1; cargo clippy --locked --offline --all-targets -j 1','exit':0,'passed':passed,'failed':0,'ignored':ignored,'new_authored_tests':24,'log':{'path':log.relative_to(m).as_posix(),'sha256':sha(log)},'clippy':{'exit':0,'warnings':'retained','path':'evidence-k021/clippy.stdout.txt','sha256':sha(ev/'clippy.stdout.txt')},'fmt':{'exit':0,'path':'evidence-k021/cargo-fmt.stdout.txt'},'physical_native':{'passed':1,'failed':0,'exit':0,'command':'HH_TEST_NATIVE_EXE=D:/homegrowh_harness/executable/homegrowth_harness.exe cargo test --locked --offline -j 1 --test native_file_lock -- --ignored --nocapture','native_sha256':'cc2dc68b79e4c6ee222ffdbe100c5792bc1bfdceddcdecde84753dff7a9c21d2','log':physical.relative_to(m).as_posix(),'sha256':sha(physical)},'note':'Authored tests, physical lock/repo integration only; not G5/G6'}
r['cargo_metadata']={'lock_registry':181,'lock_local':1,'lock_other':0,'manifest_lock_changed':False,'new_direct_registry_dependencies':[],'full_offline_metadata':{'status':'NOT_RUN K021; prior K019 exit 101 uncached rsqlite-vfs v0.1.1'},'windows_filtered_metadata':{'exit':0,'platform':'x86_64-pc-windows-msvc','registry':159,'local':1,'other':0,'path':'evidence-k021/cargo-metadata-windows.json','sha256':sha(ev/'cargo-metadata-windows.json')}}
r['reverse_dependency_impact']=['Repository uses same local store and installed native lock; model catalog persistence adapter; no Root database','Service composes existing owners with real typed Root peer, incomplete physical capabilities reject explicitly','Send runtime composes real existing owners with required Native executor and event ports; no production wiring yet','Policy reuses permission owner and repository; queue requires actual proof; terminal log paths local']
r['audit']={'evidence':'batch-review-k021.md','third_party_full':'OPEN','Root':'external peer only; no Root source edge','production':'unchanged','authored_polling':'No authored polling identified in scoped review; SQLite busy timeout zero; event-driven channels, OS pipes and child wait; full reachable audit OPEN'}
r['batch_k021']={'state':'CANDIDATE_LOCKED','new_modules':new,'physical_lines_including_tests':lines,'new_authored_tests':24,'physical_native_tests':1,'source_knowledge_pins':32,'target_pins':60,'g2_g3':'DEFERRED where missing evidence','g4':'AUTHORED_CANDIDATE_PASS','g5':'NOT_ACCEPTED; independent scoped requests','g6':'NOT_RUN','independent':{'worktree':'../chat-batch-k021-c001','branch':'rust-chat/batch-k021-c001','preflight_target_pins':60,'preflight_input_pins':32,'run_id':'c37214ca-5850-4cd3-935f-be9ae32f3856','C001':'worker-3 repository/native/permissions/service/terminal-dir/send-model (not own policy/drafts)','C002':'worker-2 policy/drafts/MCP attachment/send coordinator (not own repository/service)','status':'REQUESTED; no result accepted at lock'},'k020_disposition':{'raw':'38/40 exact FAIL, two diagnostic-envelope differences','counts':{'parser':'19/20','dispatcher':'8/8','display':'7/8','presentation':'4/4'},'report':'evidence-k021/k020-c001-report.md','report_sha256':sha(ev/'k020-c001-report.md'),'diff_sha256':sha(ev/'k020-c001-diff.json'),'limits':'Actual baseline and target controlled ports, durable run fixture actually legacy identity; retry/cancel/summary/reconnect/ACK failure/physical seal NOT_RUN'},'remaining_blockers':['Actual Native executor/Hub/terminal pump, approval and service send hooks','MCP peers, file changes/undo, watcher, fonts, CLI and renderer integration','Independent K021, K020 remaining coverage, K019 repairs, K018 cross-port order','JSON depth/UTF16 and TLS first-use independent delta','Stream-start failure race and shutdown/cancellation matrices; full reachable ZERO POLLING audit; G6 NOT_RUN']}
r['local_evidence_sha256']={p.relative_to(m).as_posix():sha(p) for p in [m/x for x in ['batch-k021.md','batch-lock-k021.json','target-lock-k021.json','test-request-batch-k021.md','batch-review-k021.md','dependency-graph-k021.json']]+[p for p in ev.iterdir() if p.is_file()]}
r['accepted_publics_added']=0;r['deleted_dossiers']=0;r['note']='K021 implementation-first substantial batch; no historical registry modification, no fabricated receipts or certification.'
rp=m/'registry-k021.json';assert not rp.exists();write(rp,r);h=sha(rp)
old=(m/'HANDOFF.md').read_bytes()
intro=f'''# CHAT RUST — K021 implementation-first batch — 2026-11-24

K010 architecture authority; K018 implementation-first sequencing. Registry-k021.json SHA256 {h}; K020 2f95984ab2e32f8d8412196718ad69050f72817c9ad87328dd2f80ebae0ca775 immutable. HEAD 6b47e41 unchanged; no production edits, commit or cutover. 60/60 target and 32/32 input pins verified main/snapshot; 43 modules / 155 edges / 0 cycles. Ten new modules ({lines} physical lines including unit tests): repository_store, repository_permission_owner, native_file_lock, terminal_log_directory, tool_dispatch_policy, intervention_queue, mcp_attachment_text, send_model, send_coordinator, workspace_service. Actual local SQLite and Native file-lock process, permission lease commit/rollback, model selection, Send admission/receipt, core service owner composition. Send not production-wired: requires Native executor and hooks, explicit unavailable for missing capabilities.

Joint authored suite 146/146 (24 new), one separate explicitly ignored physical test executed 1/1 PASS against installed Native hash cc2dc68b79e4c6ee222ffdbe100c5792bc1bfdceddcdecde84753dff7a9c21d2, fmt/clippy/Windows metadata exit 0, warnings retained. Cargo lock unchanged. K020 C001 strict 38/40 FAIL retained (diagnostics), durable run fixture legacy; no G5 acceptance. K021 C001/C002 independent disjoint non-author scope requested on isolated snapshot. G2/G3 deferred where missing, G6 NOT_RUN. Next: actual Native executor/Hub/terminal transport/pump, then physical service Send hooks, approvals/MCP/files/undo, CLI and renderer integration; preserve existing unresolved independent coverage and full reachable zero-poll audit. Earlier handoff historical.

'''
(m/'HANDOFF.md').write_bytes(intro.encode('utf-8')+old)
print('REGISTRY_SHA256',h,'TARGET',len(lock),'INPUT',len(inputs),'DAG',len(dag['nodes']),len(dag['edges']),'LINES',lines,'TESTS',passed,'PHYSICAL',1)
