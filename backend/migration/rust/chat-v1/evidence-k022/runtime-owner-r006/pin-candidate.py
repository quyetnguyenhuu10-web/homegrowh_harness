"""Freeze a candidate without modifying R005 or historical evidence."""
import hashlib
import json
import pathlib
import re
import subprocess

root = pathlib.Path.cwd()
m = root / "backend/migration/rust/chat-v1"
c = root / "package/chat-workspace/rust"
ev = m / "evidence-k022/runtime-owner-r006"

def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()

def read(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))

def write(p, data):
    if p.exists():
        raise RuntimeError(f"Refusing to overwrite {p}")
    p.write_text(json.dumps(data, indent=2, ensure_ascii=False)+"\n", encoding="utf-8")

head = subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip()
branch = subprocess.check_output(["git","branch","--show-current"],text=True).strip()
assert head == "6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4"
assert branch == "rust-chat/knowledge-v1"
prior = m/"registry-k022.json"
assert sha(prior) == "330fd015d54640db21335c180c8eba9b0841fe2b21f2db7f3608e80468764e7f"
old_target = read(m/"target-lock-k022.json")["target_sha256"]
inputs = read(m/"batch-lock-k022.json")["source_and_knowledge_sha256"]
assert all(sha(root/p)==v for p,v in inputs.items())
extra = [
    "lib/message_hub/executable/main.cpp",
    "lib/message_hub/include/message_hub/message_hub.h",
    "lib/message_hub/src/server.public.cpp",
    "lib/message_hub/src/server.delivery.support_public.cpp",
    "lib/message_hub/ts/hub-channel.ts",
    "package/chat-workspace/src/backend/terminal_native_owner.public.ts",
    "package/chat-workspace/tests/terminal-native-owner.test.ts",
    "plugins/chat-workspace/test/terminal-command-wire.test.ts",
    "backend/ROOT_ISOLATION.md",
    "docs/architecture/ROOT_CHAT_DISPATCHER_BOUNDARY.md",
]
for p in extra:
    inputs[p]=sha(root/p)
# Root public test harness only; no private Root implementation inputs.
for p in ("backend/tests/root-independent.test.mjs","backend/tests/root-process-isolation.test.mjs"):
    if (root/p).is_file():
        inputs[p]=sha(root/p)
files = [c/"Cargo.toml",c/"Cargo.lock",c/".gitignore"]
files += [p for d in ("src","tests","assets") for p in (c/d).rglob("*") if p.is_file()]
pins = {p.relative_to(c).as_posix():sha(p) for p in sorted(files)}
assert set(old_target)<=set(pins)
assert pins["Cargo.toml"]==old_target["Cargo.toml"] and pins["Cargo.lock"]==old_target["Cargo.lock"]
assert pins["src/dependencies/mcp_config.rs"]=="44dc720d5b25b642aa7885504a4d8d84321f5362a14d50b3ea1059d4b37e87f0"
write(m/"target-lock-k022-r006.json",{"id":"CHAT-K022-R006-CANDIDATE-PINS","state":"CANDIDATE_ONLY","revision":head,"target_sha256":pins})
write(m/"batch-lock-k022-r006.json",{"id":"CHAT-K022-R006-INPUT-PINS","state":"CANDIDATE_ONLY","revision":head,"source_and_knowledge_sha256":inputs,"prior_registry_sha256":sha(prior)})

# Preserve conservative prior graph (including namespace-reference edges)
# and add actual new static references. Keep namespace vs runtime distinction;
# do not turn this into a fabricated acyclic runtime graph.
graph = read(m/"dependency-graph-k022.json")
nodes=sorted(p.relative_to(c).as_posix() for p in (c/"src").rglob("*.rs"))
old_edges={(e["from"],e["to"]) for e in graph["edges"]}
edges=set(old_edges)
d="src/dependencies/"
b="src/backend/"
edges.update({
    (d+"mod.rs",d+"native_message_hub_owner.rs"),
    (d+"native_message_hub_owner.rs",d+"error_contract/mod.rs"),
    (d+"native_message_hub_owner.rs",d+"message_hub_wire.rs"),
    (b+"workspace_transport.rs",d+"native_message_hub_owner.rs"),
    (b+"workspace_service.rs",b+"terminal_command.rs"),
    (b+"workspace_service.rs",b+"terminal_log_directory.rs"),
    (b+"workspace_service.rs",b+"send_coordinator.rs"),
})
assert all(a in nodes and b in nodes for a,b in edges)
graph.update(nodes=nodes,edges=[{"from":a,"to":b} for a,b in sorted(edges)],topological_order=None,
             scope="Conservative R005 static local references (including namespace traversal) plus R006 concrete new references; historical edges retained. Not a runtime closure proof. Cycles recomputed; dynamic ownership edges separately listed.")
adj={p:[] for p in nodes}
for a,b in edges:adj[a].append(b)
indices={};low={};stack=[];on=set();scc=[]
def visit(v):
    indices[v]=low[v]=len(indices);stack.append(v);on.add(v)
    for u in adj[v]:
        if u not in indices:
            visit(u);low[v]=min(low[v],low[u])
        elif u in on:low[v]=min(low[v],indices[u])
    if low[v]==indices[v]:
        group=[]
        while True:
            u=stack.pop();on.remove(u);group.append(u)
            if u==v:break
        scc.append(sorted(group))
for v in nodes:
    if v not in indices:visit(v)
graph["cycles"]=[g for g in scc if len(g)>1]
graph["r006_runtime_ownership"]=[
    {"from":"WorkspaceService","to":"WorkspaceTransport","relation":"explicit candidate owns transport"},
    {"from":"WorkspaceTransport","to":"NativeMessageHubOwner","relation":"owns server until MCP/inbox/pump close"},
    {"from":"NativeMessageHubOwner","to":"installed native executable","relation":"blocking OS wait, binary ready, stdin EOF, joined exit"},
    {"from":"PresentationOwner","to":"Root public HTTP/SSE","relation":"external stream; cursor and single explicit start"},
    {"from":"WorkspaceService","to":"SendCoordinator terminal guard","relation":"active identity and duplicate fence"},
    {"from":"WorkspaceService","to":"Native terminal command peer","relation":"external correlated reply; no producer frontier claim"},
]
write(m/"dependency-graph-k022-r006.json",graph)
print("TARGET",len(pins),"INPUT",len(inputs),"MODULES",len(nodes),"EDGES",len(edges),"CYCLIC_SCC",len(graph["cycles"]))
