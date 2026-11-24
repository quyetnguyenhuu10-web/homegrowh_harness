"""Freeze observed source/target bytes without promoting this candidate to accepted."""
import collections
import hashlib
import json
import pathlib
import re
import subprocess

P = pathlib.Path
root = P.cwd()
m = root / "backend/migration/rust/chat-v1"
c = root / "package/chat-workspace/rust"
ev = m / "evidence-k022/mcp-runtime-r005"


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def read(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))


def write(p, value):
    if p.exists():
        raise RuntimeError(f"Refusing to overwrite {p}")
    p.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
branch = subprocess.check_output(["git", "branch", "--show-current"], text=True).strip()
assert head == "6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4"
assert branch == "rust-chat/knowledge-v1"
prior = read(m / "registry-k021.json")
targets = sorted([c / "Cargo.toml", c / "Cargo.lock", c / ".gitignore"] +
                 [p for sub in ("src", "tests", "assets") for p in (c/sub).rglob("*") if p.is_file()])
pins = {p.relative_to(c).as_posix(): sha(p) for p in targets}
assert set(prior["target_sha256"]) <= set(pins)
lock = m / "target-lock-k022.json"

# Inherit all earlier input pins, verify actual current bytes. Include direct public
# MCP source, public Native runtime, and related knowledge. No Root private source.
inputs = read(m / "batch-lock-k021.json")["source_and_knowledge_sha256"]
for path, digest in inputs.items():
    assert sha(root / path) == digest, path
paths = [
    root / "plugins/chat-workspace/scripts/chat-mcp-peer.mjs",
    root / "package/mcp_runtime/src/run.public.cpp",
    root / "docs/MCP_RUNTIME.md",
    *sorted((root / "lib/mcp-workspace/src").glob("*")),
]
for pattern in ("*mcp*", "*terminal*", "*hub*", "*executor*", "*file-undo*", "*send*"):
    for directory in ("dependency-knowledge", "public-knowledge"):
        paths += sorted((m / directory).glob(pattern))
for path in paths:
    if path.is_file():
        inputs[path.relative_to(root).as_posix()] = sha(path)
# Preserve all original repair pins in their respective evidence. Verify the
# current non-Rust source pins from the repair inputs (not superseded targets).
for d in ("hub-wire-repair-r001", "hub-channel-repair-r002", "executor-r003", "application-r004"):
    directory = m / "evidence-k022" / d
    pin_file = directory / ("pre-edit.sha256" if d == "hub-channel-repair-r002" else "pre.sha256")
    for line in pin_file.read_text(encoding="utf-8-sig").splitlines():
        match = re.match(r"^([a-fA-F0-9]{64})\s+(.+)$", line)
        if not match:
            continue
        digest, path = match.groups()
        p = root / path
        if p.is_file() and not path.startswith("package/chat-workspace/rust/"):
            assert sha(p) == digest.lower(), path
            inputs[path] = digest.lower()
assert not any((m / name).exists() for name in ("target-lock-k022.json","batch-lock-k022.json","dependency-graph-k022.json"))
write(lock, {"id": "CHAT-K022-R005-CANDIDATE-PINS", "state": "CANDIDATE_ONLY",
             "revision": head, "target_sha256": pins})
write(m / "batch-lock-k022.json", {"id": "CHAT-K022-R005-INPUT-PINS",
      "state": "CANDIDATE_ONLY", "revision": head, "source_and_knowledge_sha256": inputs,
      "prior_registry_sha256": sha(m / "registry-k021.json")})

# Conservative source-derived module graph: preserve historical edges; add all
# matching local module references from imports, qualified paths and mod declarations.
# This is not a proof of dynamic runtime reachability or completeness.
old = read(m / "dependency-graph-k021.json")
nodes = sorted(p.relative_to(c).as_posix() for p in (c/"src").rglob("*.rs"))
names = collections.defaultdict(list)
for p in nodes:
    f = P(p)
    name = f.parent.name if f.name == "mod.rs" else f.stem
    if name != "lib":
        names[name].append(p)
edges = {(e["from"], e["to"]) for e in old["edges"]}
for path in nodes:
    code = (c/path).read_text(encoding="utf-8")
    code = re.sub(r"(?m)^\s*//.*$", "", code)
    tokens = set(re.findall(r"\b([A-Za-z_]\w*)\s*::", code))
    for imp in re.findall(r"\buse\s+([^;]+);", code):
        tokens.update(re.findall(r"\b[A-Za-z_]\w*\b", imp))
    tokens.update(re.findall(r"\bmod\s+([A-Za-z_]\w*)\s*;", code))
    for token in tokens:
        for dep in names.get(token, []):
            if dep != path:
                edges.add((path, dep))
assert all(a in nodes and b in nodes for a,b in edges)
adj = {p: [] for p in nodes}
for a,b in sorted(edges):
    adj[a].append(b)
seen, stack, on_stack, idx, low, scc = set(), [], set(), {}, {}, []


def visit(v):
    idx[v] = low[v] = len(idx)
    seen.add(v)
    stack.append(v)
    on_stack.add(v)
    for u in adj[v]:
        if u not in seen:
            visit(u)
            low[v] = min(low[v], low[u])
        elif u in on_stack:
            low[v] = min(low[v], idx[u])
    if low[v] == idx[v]:
        group = []
        while True:
            u = stack.pop()
            on_stack.remove(u)
            group.append(u)
            if u == v:
                break
        scc.append(sorted(group))


for v in nodes:
    if v not in seen:
        visit(v)
cycles = [s for s in scc if len(s) > 1]
graph = {"nodes": nodes, "edges": [{"from": a, "to": b} for a,b in sorted(edges)],
         "asset_edges": old["asset_edges"], "cycles": cycles,
         "topological_order": None if cycles else [s[0] for s in reversed(scc)],
         "scope": "Conservative static local module references plus inherited historical edges; may overapproximate; runtime closure and reverse dependency certification OPEN."}
write(m / "dependency-graph-k022.json", graph)
print("TARGET", len(pins), "INPUT", len(inputs), "MODULES", len(nodes), "EDGES", len(edges),
      "CYCLIC_SCC", len(cycles), "TARGET_LOCK", sha(lock))
