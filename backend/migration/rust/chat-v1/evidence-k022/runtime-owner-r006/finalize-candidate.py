"""Record frozen candidate and actual receipts; preserve prior evidence."""
import hashlib, json, pathlib, re, subprocess, tomllib, collections
root = pathlib.Path.cwd()
m = root / "backend/migration/rust/chat-v1"
c = root / "package/chat-workspace/rust"
ev = m / "evidence-k022/runtime-owner-r006"
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def read(p): return json.loads(p.read_text(encoding="utf-8-sig"))
def txt(p):
    b = p.read_bytes()
    return b.decode("utf-16") if b[:2] in (b"\xff\xfe",b"\xfe\xff") else b.decode("utf-8-sig",errors="replace")
def write(p,s):
    if p.exists(): raise RuntimeError(f"Refusing overwrite {p}")
    p.write_text(s,encoding="utf-8")
def ref(p): return {"path":p.relative_to(m).as_posix(),"sha256":sha(p)}
def receipt(name,log=None):
    p=ev/(name+".exit")
    if not p.exists(): return {"status":"NOT_RUN_OR_NO_FINAL_RECEIPT","exit":None}
    code=int(txt(p).strip())
    r={"status":"PASS" if code==0 else "FAIL","exit":code,"exit_receipt":ref(p)}
    q=ev/(log or name+".log")
    if q.is_file():
        r["log"]=ref(q)
        counts=re.findall(r"test result: .*?(\d+) passed; (\d+) failed; (\d+) ignored",txt(q))
        if counts: r.update(zip(("passed","failed","ignored"),map(sum,zip(*[tuple(map(int,x)) for x in counts]))))
    return r
prior=m/"registry-k022.json"
assert sha(prior)=="330fd015d54640db21335c180c8eba9b0841fe2b21f2db7f3608e80468764e7f"
target_lock=m/"target-lock-k022-r006.json"
batch_lock=m/"batch-lock-k022-r006.json"
graph_path=m/"dependency-graph-k022-r006.json"
target=read(target_lock)["target_sha256"]
inputs=read(batch_lock)["source_and_knowledge_sha256"]
assert len(target)==90 and len(inputs)==94
assert all(sha(c/p)==h for p,h in target.items()),"target changed"
assert all(sha(root/p)==h for p,h in inputs.items()),"input changed"
head=subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip()
branch=subprocess.check_output(["git","branch","--show-current"],text=True).strip()
assert head=="6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4" and branch=="rust-chat/knowledge-v1"
old_ev={}
for d in ("hub-wire-repair-r001","hub-channel-repair-r002","executor-r003","application-r004","mcp-runtime-r005"):
    directory=m/"evidence-k022"/d
    matches=[re.match(r"^([a-fA-F0-9]{64})\s+(.+)$",line) for line in txt(directory/"evidence.sha256").splitlines()]
    count=0
    for match in matches:
        if match:
            assert sha(directory/match.group(2))==match.group(1).lower(),(d,match.group(2))
            count+=1
    old_ev[d]=count
assert sum(v for k,v in old_ev.items() if k!="mcp-runtime-r005")==81
validation={k:receipt(k) for k in ("fmt-initial","check-initial","fmt-final","check-final","physical","test-final","clippy-final","root-physical","fmt-post-root","check-post-root")}
for k in ("metadata-final","metadata-windows"): validation[k]=receipt(k,k+".json")
native=pathlib.Path("D:/homegrowh_harness/executable/homegrowth_harness.exe")
root_dist=pathlib.Path("D:/homegrowh_harness/backend/dist/root.mjs")
nh=sha(native); rh=sha(root_dist)
assert nh=="cc2dc68b79e4c6ee222ffdbe100c5792bc1bfdceddcdecde84753dff7a9c21d2"
assert rh=="eb1fa7dadac715a7fded57fad6344c116796958c4efedcbb0bc6bbba7d4717bf"
for p in ev.glob("native-*.sha256"): assert txt(p).strip().lower()==nh,p
for p in ev.glob("root-*.sha256"): assert txt(p).strip().lower()==rh,p
lock=tomllib.loads((c/"Cargo.lock").read_text(encoding="utf-8"))
def count(pkgs):return dict(collections.Counter("local" if not p.get("source") else "registry" if p["source"].startswith("registry+") else "other" for p in pkgs))
md={k:count(read(ev/(k+".json"))["packages"]) for k in ("metadata-final","metadata-windows") if validation[k]["status"]=="PASS"}
ind=m/"evidence-k022/independent-mcp-config-c002-r006"
ind_pins={p.relative_to(ind).as_posix():sha(p) for p in sorted(ind.rglob("*")) if p.is_file() and "target" not in p.relative_to(ind).parts and "node_modules" not in p.relative_to(ind).parts}
assert target["src/dependencies/mcp_config.rs"]=="44dc720d5b25b642aa7885504a4d8d84321f5362a14d50b3ea1059d4b37e87f0"
graph=read(graph_path)
changes=[{"path":p,"prior":read(prior)["target_sha256"].get(p),"current":h} for p,h in target.items() if read(prior)["target_sha256"].get(p)!=h]
ledger=m/"migration-ledger-k022-r006.md"
lines=["# K022 R006 — Native runtime ownership candidate","",f"HEAD {head}; branch {branch}; no commit or production cutover.",f"Post-validation frozen pins: {len(target)}/{len(target)} target; {len(inputs)}/{len(inputs)} inputs. Prior evidence manifest verification: {old_ev}.","", "## Actual receipts","", "| Phase | Exit | Status | PASS | FAIL | IGNORED |","|---|---:|---|---:|---:|---:|"]
for k,v in validation.items(): lines.append(f"| {k} | {v['exit']} | {v['status']} | {v.get('passed','—')} | {v.get('failed','—')} | {v.get('ignored','—')} |")
lines+=["","Physical Native and Root tests are separately opt-in, not included as normal-suite passes. Root public API fixture uses existing built artifact and isolated database. Even on success, no provider Send, Native Session, real sandbox tool or durable SSE event proof.","",f"Native SHA256 {nh}; Root artifact SHA256 {rh}.","", "Independent config C002: 42 raw-exact PASS / 6 FAIL / 1 NOT_RUN; all 48 executed filesystem snapshots exact. Original read-date direct serde remains FAIL; supplemental actual document_json projection exact. C001 and manager raw failures retained.", "",f"Cargo.lock: {count(lock['package'])}; metadata: {md}. Conservative graph: {len(graph['nodes'])} nodes, {len(graph['edges'])} edges, {len(graph['cycles'])} cyclic SCC(s), not runtime closure proof.","","Remaining gaps and implementation delta: ../../migration-ledger-k022-r006.md. G5 NOT_ACCEPTED, G6 full integration NOT_RUN, reachable Native polling/frontier SOURCE_BLOCKER."]
write(ev/"report.md","\n".join(lines)+"\n")
write(ev/"evidence.sha256","".join(f"{sha(p)}  {p.name}\n" for p in sorted(ev.iterdir()) if p.is_file() and p.name!="evidence.sha256"))
registry={"record_id":"CHAT-V1-K022-R006","state":"IMPLEMENTATION_CANDIDATE_NOT_ACCEPTED","source_revision":head,"branch":branch,"prior_registry":ref(prior),"target_sha256":target,"changed_files":changes,"input_pins":len(inputs),"target_lock":ref(target_lock),"batch_lock":ref(batch_lock),"dependency_graph":ref(graph_path),"validation":validation,"native_sha256":nh,"root_dist_sha256":rh,"prior_evidence_pins":old_ev,"cargo_lock_counts":count(lock["package"]),"cargo_metadata_counts":md,"independent_config":{"status":"STRICT_FAIL","passed":42,"failed":6,"not_run":1,"raw_exact":42,"executed_disk_exact":48,"report":ref(ind/"report.md"),"evidence_sha256":ind_pins},"independent_manager":{"status":"PRIOR_STRICT_FAIL_NOT_RERUN","prior_registry":ref(prior)},"ledger":ref(ledger),"evidence":ref(ev/"evidence.sha256"),"gates":{"G2_G3":"OPEN","G4":"see actual command receipts","G5":"NOT_ACCEPTED","G6":"FULL_INTEGRATION_NOT_RUN","production_cutover":False,"runtime_closure":"OPEN","zero_polling_reachable":"SOURCE_BLOCKER"}}
reg=m/"registry-k022-r006.json"
write(reg,json.dumps(registry,indent=2,ensure_ascii=False)+"\n")
handoff=m/"HANDOFF.md"
intro=f"""# CHAT RUST — K022 R006 implementation candidate — 2026-11-24

Registry-k022-r006.json SHA256 {sha(reg)}; 90 target/94 input pins verified post-validation; previous manifests {old_ev}. HEAD {head}, branch {branch}; no commit or production cutover. Actual Windows owned Hub/transport, terminal finish-early candidate path with identity/duplicate/control fence, presentation lifecycle and MCP repair. Actual receipts in evidence-k022/runtime-owner-r006/report.md. Native physical {validation['physical']}; Root physical {validation['root-physical']}; normal tests {validation['test-final']}.

Independent config C002 42 raw exact PASS / 6 FAIL / 1 NOT_RUN; 48/48 executed disk snapshots; explicit datetime projection exact, direct serde still FAIL. R005 manager 13/20 strict FAIL retained. Keep K021 eight raw mismatches and all prior evidence. See migration-ledger-k022-r006.md. Next actual isolated provider Send + Native tool/sandbox and durable SSE receipt, active terminal finish-early, remaining Desktop owners and integration; no claim of authoritative drain or zero-poll reachable Native. G5 NOT_ACCEPTED, full G6 NOT_RUN.

"""
handoff.write_bytes(intro.encode("utf-8")+handoff.read_bytes())
print("REGISTRY",sha(reg),"TARGET",len(target),"INPUT",len(inputs),"PRIOR_EVIDENCE",old_ev)
print(json.dumps(validation,ensure_ascii=False))
