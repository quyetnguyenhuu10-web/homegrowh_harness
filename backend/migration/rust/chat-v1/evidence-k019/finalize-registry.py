import pathlib,hashlib,json,re,tomllib,collections,subprocess
P=pathlib.Path;m=P('backend/migration/rust/chat-v1');c=P('package/chat-workspace/rust');ev=m/'evidence-k019'
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def read(p):return json.loads(p.read_text(encoding='utf-8-sig'))
def write(p,o):p.write_text(json.dumps(o,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
r=read(m/'registry-k018.json')
assert sha(m/'registry-k018.json')=='155b7e0ad4faf808971c4da89f06493a17cc91dde72264639272849512540588'
assert sha(m/'registry-k017.json')=='a43930ba482f42b60ea4880a7c7789f31b777d9ddd1d4cbcc2e3eb3428aa9e05'
lock=read(m/'target-lock-k019.json')['target_sha256']
inputs=read(m/'batch-lock-k019.json')['source_and_knowledge_sha256']
assert len(lock)==44 and len(inputs)==33
assert all(sha(c/p)==h for p,h in lock.items())
assert all(sha(P(p))==h for p,h in inputs.items())
wt=P('../chat-batch-k019-c001')
assert all(sha(wt/c/p)==h for p,h in lock.items())
assert all(sha(wt/P(p))==h for p,h in inputs.items())
changes=[dict(path=p,prior=r['target_sha256'].get(p),current=h) for p,h in lock.items() if r['target_sha256'].get(p)!=h]
dag=read(m/'dependency-graph-k019.json')
assert len(dag['nodes'])==29 and len(dag['edges'])==72 and dag['cycles']==0
def txt(p):
    b=p.read_bytes()
    if b[:2] in (b'\xff\xfe',b'\xfe\xff'):return b.decode('utf-16')
    return b.decode('utf-8-sig',errors='replace')
log=ev/'cargo-test.stdout.txt'
passed=sum(map(int,re.findall(r'test result: ok\. (\d+) passed',txt(log))))
initial=sum(map(int,re.findall(r'test result: ok\. (\d+) passed',txt(ev/'cargo-test-initial.stdout.txt'))))
assert passed==106 and initial==99
ex=read(ev/'exits.json');assert ex['fmt']==ex['test']==ex['clippy']==0
meta=read(ev/'cargo-metadata-windows.json')
def counts(pkgs):return dict(collections.Counter('local' if not p.get('source') else 'registry' if p['source'].startswith('registry+') else 'other' for p in pkgs))
lc=counts(tomllib.loads((c/'Cargo.lock').read_text())['package']);wc=counts(meta['packages'])
assert lc=={'registry':172,'local':1} and wc=={'registry':150,'local':1}
(ev/'cargo-metadata-full-failure.txt').write_text('Command: cargo metadata --manifest-path package/chat-workspace/rust/Cargo.toml --locked --offline --format-version 1\nExit: 101\nCaptured stderr from command:\nerror: failed to download \x60rsqlite-vfs v0.1.1\x60\n\nCaused by:\n  attempting to make an HTTP request, but --offline was specified\n',encoding='utf-8')
r.update(record_id='CHAT-V1-K019',prior_registry={'path':'registry-k018.json','sha256':sha(m/'registry-k018.json')},target_sha256=lock,changed_files=changes,dag=dag)
r['validation']={'command':'cargo fmt --check; cargo test --locked --offline','exit':0,'passed':passed,'failed':0,'new_authored_tests':27,'initial':{'exit':0,'passed':initial,'path':'evidence-k019/cargo-test-initial.stdout.txt','sha256':sha(ev/'cargo-test-initial.stdout.txt')},'log':{'path':'evidence-k019/cargo-test.stdout.txt','sha256':sha(log)},'clippy':{'exit':0,'command':'cargo clippy --locked --offline --all-targets','warnings':'present','path':'evidence-k019/clippy.stdout.txt','sha256':sha(ev/'clippy.stdout.txt')},'fmt':{'exit':0,'path':'evidence-k019/cargo-fmt.stdout.txt'},'note':'Authored only, not G5 or production integration'}
r['cargo_metadata']={'lock_registry':172,'lock_local':1,'lock_other':0,'manifest_lock_changed':True,'new_direct_registry_dependencies':['toml','regex','rusqlite','uuid'],'full_offline_metadata':{'exit':101,'reason':'uncached rsqlite-vfs v0.1.1'},'windows_filtered_metadata':{'exit':0,'platform':'x86_64-pc-windows-msvc','registry':150,'local':1,'other':0,'path':'evidence-k019/cargo-metadata-windows.json','sha256':sha(ev/'cargo-metadata-windows.json')}}
r['reverse_dependency_impact']=['ModelCatalog depends on actual Chat-local registry/cache/selection validator and Session config catalog; store/service ports not integrated','Static config maps actual local Send configuration, model catalog/config data closure; Root portable payload stripping pending','Permission options, storage readiness and workspace-directory check do not own Native permission authority','Prior K018 target pins unchanged except module declarations and Cargo manifest/lock']
r['audit']={'evidence':'batch-review-k019.md','third_party_full':'OPEN','Root':'external peer only; no Root source edge','production':'unchanged','known_npm_environment':'unchanged; not rerun','authored_polling':'No authored polling identified in scoped review; SQLite busy timeout zero; full reachable native and library audit OPEN'}
r['batch_k019']={'state':'CANDIDATE_LOCKED','new_modules':[x['path'] for x in changes if x['prior'] is None],'physical_lines_including_tests':3165,'new_authored_tests':27,'source_knowledge_pins':33,'target_pins':44,'g2_g3':'DEFERRED where missing evidence','g4':'AUTHORED_CANDIDATE_PASS','g5':'NOT_ACCEPTED; independent C001 snapshot prepared and requested','g6':'NOT_RUN','independent':{'worktree':'../chat-batch-k019-c001','branch':'rust-chat/batch-k019-c001','preflight_target_pins':44,'preflight_input_pins':33,'run_id':'5287d7ab-a32c-4b7d-8879-c25f76314183','status':'REQUESTED; result not available at lock'},'k018_disposition':{'C001':{'normalized_pass':113,'strict_pass':105,'diagnostic_delta':8,'scope':'not full error parity'},'C002':{'strict_pass':7,'total':11,'raw':'FAIL','baseline_defects':['loss of structured error cause','late duration after deletion'],'contract_unknown':['cross-port recovery start order'],'diagnostic_delta':'JS stack not fabricated'},'global_g5':'NOT_ACCEPTED'},'remaining_blockers':['Repository store/service composition, caller admission and actual event/ACK delivery','Independent K019 differential and K018 cross-channel ordering contract','JSON wire depth/iterative lifecycle and UTF16 config edge parity','TLS first-use independent delta','Presentation/display/dispatcher, Native/terminal/MCP, file changes/undo, workspace service/CLI and renderer integration','Full reachable ZERO POLLING/native/dependency audit; G6 actual cutover NOT_RUN']}
r['local_evidence_sha256']={p.relative_to(m).as_posix():sha(p) for p in [m/x for x in ['batch-k019.md','batch-lock-k019.json','target-lock-k019.json','test-request-batch-k019.md','batch-review-k019.md','dependency-graph-k019.json']]+[p for p in ev.iterdir() if p.is_file()]}
r['accepted_publics_added']=0;r['deleted_dossiers']=0;r['note']='K019 implementation-first substantial batch; no historical registry modification; no certification without evidence.'
rp=m/'registry-k019.json'
assert not rp.exists()
write(rp,r)
h=sha(rp)
old=(m/'HANDOFF.md').read_bytes()
intro=f'''# CHAT RUST — K019 implementation-first batch — 2026-11-24

K010 architecture authority; K018 implementation-first sequencing. Registry-k019.json SHA256 {h}; K018 155b7e0ad4faf808971c4da89f06493a17cc91dde72264639272849512540588 immutable. HEAD 6b47e41 unchanged; no commit/cutover or production edits. 44/44 target and 33/33 input pins verified (also in new independent snapshot), 29 Rust module nodes/72 edges/0 cycles. Ten new candidates (3165 physical source lines including tests), eight backend owners and two Session data-only dependencies: legacy_model, local_config, model_cache, model_registry, model_catalog, permission_catalog, storage_ready, workspace_directory_validator, session_model_catalog, session_static_config.

Actual local TOML/JSON and filesystem, read-only SQLite with zero busy timeout, staged namespace claims, token/revision and private/public catalog, typed repository selection port FIFO with explicit drain. No Root implementation, Native grant, TS fallback, fake durable receipt or legacy disk fallback. Joint fmt PASS, cargo test --locked --offline 106/106 (27 new), clippy exit 0 warnings. Lock 1 local/172 registry/0 other; Windows metadata 1 local/150 registry/0 other, full offline metadata FAIL 101 uncached rsqlite-vfs retained. K018 C001 normalized 113/113, strict 105/113 diagnostic deltas; C002 strict 7/11 FAIL, two proven baseline defects (cause loss, stale post-delete recovery), cross-port ordering CONTRACT_UNKNOWN. No global G5; no G6. G2/G3 missing DEFERRED. C001 K019 independent fresh snapshot prepared/requested, result not accepted. Evidence and next request in K019 registry. Next substantial cluster Presentation/Display/tool-status DSL/dispatcher or Repository according to DAG; complete actual store/service integration, verify event ordering/close/admission; JSON depth, TLS delta and full reachable audit remain open. Do not re-port candidates absent demonstrated mismatch.

'''
(m/'HANDOFF.md').write_bytes(intro.encode('utf-8')+old)
print('REGISTRY_SHA256',h)
print('TARGET_LOCK_SHA256',sha(m/'target-lock-k019.json'))
print('INPUT_LOCK_SHA256',sha(m/'batch-lock-k019.json'))
print('TARGET',len(lock),'INPUT',len(inputs),'DAG',len(dag['nodes']),len(dag['edges']),'TESTS',passed)

