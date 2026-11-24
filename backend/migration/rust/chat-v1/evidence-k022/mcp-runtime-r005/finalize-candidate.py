"""Record actual receipts only; no acceptance or implicit PASS."""
import hashlib
import json
import pathlib
import re
import subprocess
import tomllib
import collections

root = pathlib.Path.cwd()
m = root / "backend/migration/rust/chat-v1"
c = root / "package/chat-workspace/rust"
ev = m / "evidence-k022/mcp-runtime-r005"


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def read(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))


def txt(p):
    b = p.read_bytes()
    return b.decode("utf-16") if b[:2] in (b"\xff\xfe", b"\xfe\xff") else b.decode("utf-8-sig", errors="replace")


def write(p, content):
    if p.exists():
        raise RuntimeError(f"Refusing overwrite: {p}")
    p.write_text(content, encoding="utf-8")


def receipt(name, log=None):
    p = ev / (name + ".exit")
    if not p.exists():
        return {"status": "NOT_RUN_OR_NO_FINAL_RECEIPT", "exit": None}
    code = int(txt(p).strip())
    log = ev / (log or (name + ".log"))
    result = {"exit": code, "status": "PASS" if code == 0 else "FAIL",
              "exit_path": p.relative_to(m).as_posix(), "exit_sha256": sha(p)}
    if log.is_file():
        result.update(log=log.relative_to(m).as_posix(), log_sha256=sha(log))
        counts = re.findall(r"test result: .*?(\d+) passed; (\d+) failed; (\d+) ignored", txt(log))
        if counts:
            result.update(zip(("passed","failed","ignored"), map(sum, zip(*[tuple(map(int,x)) for x in counts]))))
    return result


target = read(m/"target-lock-k022.json")["target_sha256"]
inputs = read(m/"batch-lock-k022.json")["source_and_knowledge_sha256"]
assert all(sha(c/p) == h for p,h in target.items()), "Target changed after freeze"
assert all(sha(root/p) == h for p,h in inputs.items()), "Input changed after freeze"
head = subprocess.check_output(["git","rev-parse","HEAD"], text=True).strip()
branch = subprocess.check_output(["git","branch","--show-current"], text=True).strip()
assert head == "6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4" and branch == "rust-chat/knowledge-v1"
prior = read(m/"registry-k021.json")
graph = read(m/"dependency-graph-k022.json")
validation = {k:receipt(k) for k in ("fmt","check","test","native_mcp_peer","native_mcp_manager",
                                    "fmt-final","check-final","physical-final","test-final","clippy-final")}
validation["metadata-final"] = receipt("metadata-final","metadata-final.json")
validation["metadata-windows"] = receipt("metadata-windows","metadata-windows.json")
native = {}
for stem in ("native-before","native-after","native-final-before","native-final-after"):
    p = ev/(stem+".sha256")
    if p.is_file():
        native[stem] = txt(p).strip().lower()
native["actual_current"] = sha(pathlib.Path("D:/homegrowh_harness/executable/homegrowth_harness.exe"))
expected = "cc2dc68b79e4c6ee222ffdbe100c5792bc1bfdceddcdecde84753dff7a9c21d2"
assert all(v == expected for v in native.values())
lock = tomllib.loads((c/"Cargo.lock").read_text(encoding="utf-8"))
lock_counts = dict(collections.Counter("local" if not p.get("source") else "registry" if p["source"].startswith("registry+") else "other" for p in lock["package"]))
md_counts = {}
for name in ("metadata-final","metadata-windows"):
    if validation[name]["status"] == "PASS":
        packages = read(ev/(name+".json"))["packages"]
        md_counts[name] = dict(collections.Counter("local" if not p.get("source") else "registry" if p["source"].startswith("registry+") else "other" for p in packages))
old_ev = {}
for d in ("hub-wire-repair-r001","hub-channel-repair-r002","executor-r003","application-r004"):
    directory = m/"evidence-k022"/d
    lines = txt(directory/"evidence.sha256").splitlines()
    matches = [re.match(r"^([a-fA-F0-9]{64})\s+(.+)$",line) for line in lines]
    count = 0
    for match in matches:
        if match:
            assert sha(directory/match.group(2)) == match.group(1).lower()
            count += 1
    old_ev[d] = count
assert sum(old_ev.values()) == 81
ind = m/"evidence-k022/independent-mcp-config-c001"
assert target["src/dependencies/mcp_config.rs"] == "2376c54973ef39bb7cf7e36a49cd3699a889114b46bd42a489fed6318c6716c2"
ind_report = ind/"report.md"
assert ind_report.is_file()
manager_report = m/"evidence-k022/independent-mcp-manager-c001/report.md"
assert manager_report.is_file()
assert target["src/backend/mcp_manager.rs"] == "d88507d180968062089255eea7c84e17cda9a8c1391fa9cbf20e79bd106193a6"
changes = [{"path":p,"prior":prior["target_sha256"].get(p),"current":h}
           for p,h in target.items() if prior["target_sha256"].get(p)!=h]
lines = [
    "# K022 R005 — MCP runtime implementation candidate",
    "", f"HEAD {head}; branch {branch}. No commit, no production cutover.",
    f"Frozen candidate pins {len(target)}/{len(target)}; inputs {len(inputs)}/{len(inputs)} verified post-validation.",
    f"Prior evidence pins: {old_ev}; total 81/81 verified.",
    "", "## Actual command receipts", "",
    "| Command/phase | Exit | Status | PASS | FAIL | IGNORED |",
    "|---|---:|---|---:|---:|---:|",
]
for name,v in validation.items():
    lines.append(f"| {name} | {v['exit']} | {v['status']} | {v.get('passed','—')} | {v.get('failed','—')} | {v.get('ignored','—')} |")
lines += ["", "Physical tests are opt-in, not counted as normal suite passes. Initial candidate logs and diagnostics retained. Final source includes additional ready-address, shutdown true/exit-zero, mutation cancellation and transport readiness fences. Actual installed Native hash unchanged wherever recorded.",
          "", "Independent config: 33 PASS / 15 FAIL / 1 NOT_RUN, raw byte equality 27/49. Strict parity FAIL. Evidence: ../independent-mcp-config-c001/report.md; candidate config hash unchanged. Independent manager: 13 PASS / 7 FAIL, controlled peer only, actual source/target APIs; ../independent-mcp-manager-c001/report.md. No independent acceptance or certification for peer/runtime composition.",
          "", f"Cargo.lock counts {lock_counts}; metadata counts {md_counts}. Local crate only in lock; this is not runtime closure certification.",
          f"Conservative source graph: {len(graph['nodes'])} nodes, {len(graph['edges'])} edges, {len(graph['cycles'])} cyclic SCC(s) including namespace traversal and module declaration edges. No invented DAG.",
          "", "## Actual implementation", "",
          "- Rust MCP config, manager, Native peer, workspace transport; real local registration; Send policy gate; Desktop list/create/connect; cleanup and pump explicit readiness.",
          "- Physical workspace fixture, when PASS, establishes real Hub registration and test-producer delivery only. No Native terminal producer frontier or presentation persistence proof.",
          "- External local Hub endpoint required; physical owned Hub launch and Root HTTP/SSE end-to-end NOT_RUN. Default production constructor unchanged.",
          "- No scoped Rust polling introduced; Native reachable polling still SOURCE_BLOCKER.",
          "", "Remaining defects, contract gaps and old independent failures: ../../migration-ledger-k022.md. No LOCKED/ACCEPTED or cutover claim."]
report = ev/"report.md"
write(report, "\n".join(lines)+"\n")
evidence_files = sorted(p for p in ev.iterdir() if p.is_file() and p.name!="evidence.sha256")
write(ev/"evidence.sha256", "".join(f"{sha(p)}  {p.name}\n" for p in evidence_files))
registry = {
    "record_id":"CHAT-V1-K022-R005", "state":"IMPLEMENTATION_CANDIDATE_NOT_ACCEPTED",
    "source_revision":head, "branch":branch,
    "prior_registry":{"path":"registry-k021.json","sha256":sha(m/"registry-k021.json")},
    "target_sha256":target, "changed_files":changes, "input_pins":len(inputs),
    "target_lock":{"path":"target-lock-k022.json","sha256":sha(m/"target-lock-k022.json")},
    "batch_lock":{"path":"batch-lock-k022.json","sha256":sha(m/"batch-lock-k022.json")},
    "dependency_graph":{"path":"dependency-graph-k022.json","sha256":sha(m/"dependency-graph-k022.json"),"scope":graph["scope"]},
    "validation":validation, "native_sha256":native, "prior_evidence_pins":old_ev,
    "cargo_lock_counts":lock_counts, "cargo_metadata_counts":md_counts,
    "independent_config":{"status":"STRICT_FAIL","passed":33,"failed":15,"not_run":1,"raw_exact":27,
                          "report":ind_report.relative_to(m).as_posix(),"report_sha256":sha(ind_report)},
    "independent_manager":{"status":"STRICT_FAIL","passed":13,"failed":7,"not_run":0,"controlled_peer":True,
                           "report":manager_report.relative_to(m).as_posix(),"report_sha256":sha(manager_report)},
    "ledger":{"path":"migration-ledger-k022.md","sha256":sha(m/"migration-ledger-k022.md")},
    "evidence":{"path":ev.relative_to(m).as_posix(),"manifest_sha256":sha(ev/"evidence.sha256")},
    "gates":{"G2_G3":"OPEN","G4":"see exact command receipts","G5":"NOT_ACCEPTED","G6":"NOT_RUN",
             "production_cutover":False,"runtime_closure":"OPEN","zero_polling_reachable":"SOURCE_BLOCKER"},
    "note":"Candidate-only pins, not accepted/locked. Prior checkpoints and raw failures retained."
}
reg = m/"registry-k022.json"
write(reg,json.dumps(registry,indent=2,ensure_ascii=False)+"\n")
handoff=m/"HANDOFF.md"
intro = f"""# CHAT RUST — K022 R005 implementation candidate — 2026-11-24

Registry-k022.json SHA256 {sha(reg)}; target pins {len(target)} and inputs {len(inputs)} verified post-validation; prior R001–R004 evidence 81/81. HEAD {head}, branch {branch}; no commit or production cutover. R005 adds real Rust MCP config/manager/Native peer and workspace transport composition. Explicit physical candidate requires trusted local Hub endpoint, actual Terminal registration, MCP ready and presentation pump readiness before Send; default production path not cut over. Full final validation receipts in evidence-k022/mcp-runtime-r005/report.md.

Independent MCP config 33 PASS / 15 FAIL / 1 NOT_RUN (raw JSONL equality 27/49); manager 13 PASS / 7 FAIL (controlled peer, actual APIs); no acceptance. Keep K021 C001 eight raw mismatches and all previous evidence. Remaining classifications in migration-ledger-k022.md. Native Terminal frontier and Native polling SOURCE_BLOCKER; Root/Native end-to-end, owned Hub process, terminal finish-early, extensions, host/conversation/watchers/fonts and other Desktop coverage still open. Continue implementation and repair; do not claim production cutover or authoritative drain.

"""
handoff.write_bytes(intro.encode("utf-8")+handoff.read_bytes())
print("REGISTRY",sha(reg),"TARGET",len(target),"INPUT",len(inputs),"VALIDATION",json.dumps(validation))
