from pathlib import Path
import hashlib,json,subprocess
m=Path("backend/migration/rust/chat-v1")
c=Path("package/chat-workspace/rust")
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def write(p,j):p.write_text(json.dumps(j,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
old=json.loads((m/"registry-k019.json").read_text(encoding="utf-8"))
assert sha(m/"registry-k019.json")=="b4ba9e6d26c563f54a67fb216827fcce1384d00a6953e1c8163bc0d7d414fef8"
assert sha(m/"registry-k018.json")=="155b7e0ad4faf808971c4da89f06493a17cc91dde72264639272849512540588"
source = {
"lib/tool-status/src/tool_status.public.ts":"f1334c30e3a2c1e7a98a2f54769a81913f233d2393a5bb438bd302a03c4f6719",
"lib/tool-status/src/tool_status.contract.ts":"020067bada3c7a38214c05ddebe2753693195eba5be31c74f726d8efa399a347",
"lib/tool-status/src/json_failure.ts":"4b206d6b362c76ebc9612706ba6acf50f9618537f5f73ff69475e79b8954b71f",
"lib/tool-status/src/json_failure.contract.ts":"61256da9b5dda6a2bc22f0e5021677de3a524fe6625af6902c5d91549c6ab3d4",
"lib/tool-status/tool_status.json":"3702f2428aaba7fa8a7498b81b5fb3a4a65934e5b61bca3b2d24e3df13a98f1c",
"package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts":"6f17573512cb404701da3516b38136e660c1392525a6535760dc8f5925232b9a",
"package/chat-workspace/src/backend/display_projection.public.ts":"80805b4d9eb2fe5c41688bd416114f11c1a648c872e3093bc60d17e195b92fab",
"package/chat-workspace/src/backend/presentation.public.ts":"d4526c29061e423406a8a24c2b01218aa1776a001cc9090d02f80605b6ad58b7",
"package/desktop_protocol/src/protocol.public.ts":"27c67df1d7a140e63d9276274bfa3515de70062e0dcea2ff13d7aed6dc738998",
"package/desktop_protocol/src/protocol.contract.ts":"ffa7b39ed4793147c182de08770d5ad3bcdff8ceb526d9be239045f419bc26e0",
"plugins/chat-workspace/scripts/workspace-backend-service.mjs":"bdba8da8660ee9bb0b44d75a068cfac9c7f1dcdb37a483c3c997378e6c696274",
"plugins/chat-workspace/scripts/chat-conversation-views.mjs":"af15c6a0be532293df6b0195e5b5a7f8058cea0685f611965e734dc01fc8f457",
"package/conversation-timeline/src/transcript.public.ts":"6b7fad178e5a8deccfd08b0ab06c5ee66277bc3d4ea5a287ba2e010756041f7f",
"package/conversation-timeline/src/types.ts":"3518d8a79e008c5cb509f497601d9450bc18d5d8b2c4983eb5ec7278c7ad72fe",
"lib/parse-token/src/token.json":"35926dc42a75596b20150ade23c356f101086f9275bdce771942db21b19a9669",
"lib/parse-token/src/parse_token.contract.ts":"8a5ac2ea625ab5211e96db7b0a65bfd6a95460205493929811c7f8ef57ae8f39",
"lib/tool-status/tests/tool_status.test.mjs":"8416ab13169c5d8bb55138f52d345605e09486c458d70fa4fe9154b48073c8df",
"lib/tool-status/tests/runtime.test.mjs":"3060b9188f073cac46a7ff87822a02920057fada50087838ccd1eb94b0ac44a0",
"lib/tool-status/tests/errors.test.mjs":"40333efcF05f300f7cb14288456ee74eb9fbc266d68e75d8248490b1e5f980a7".lower(),
"lib/tool-status/tests/execute-batch.test.mjs":"2da1a1f721098d79ee9ba8ba81104cf8359dae831c487bdc711542c222af4185",
"plugins/chat-workspace/test/presentation-live-phases.test.ts":"cff88a3f639351136f042db35f4c5abbee12e07".lower(),
}
# Last test pin is extracted from full dossier directly below; avoid relying on an abbreviated constant.
source["plugins/chat-workspace/test/presentation-live-phases.test.ts"]="cff88a3f639351136f042db35f4c5abbf012e30e079c8e4618999f4c4af7d899"
source["plugins/chat-workspace/test/presentation-physical-owner.test.ts"]="853beac6ab0185efcf2d20f85b7ce051e0dd9b10b7d8f25fcfbbE1106C90223A".lower()
for p,h in source.items():
    assert sha(Path(p))==h,(p,sha(Path(p)),h)
assert subprocess.run(["git","diff","--quiet","HEAD","--",*source]).returncode==0
for name in ("dependency-knowledge/tool-status-parser.md","dependency-knowledge/tool-presentation-dispatcher.md","public-knowledge/display-projection.md","public-knowledge/presentation.md","dependency-rust-map-k010.md","dependency-replacement-index-k010.json","target-dag-k010.json","registry-k019.json","batch-k019.md"):
    p=m/name;source[p.as_posix()]=sha(p)
write(m/"batch-lock-k020.json",{"id":"CHAT-K020-BATCH-INPUT","revision":old["source_revision"],"source_and_knowledge_sha256":source,"prior_registry_sha256":sha(m/"registry-k019.json")})
# Scope freeze for three completed K020 modules and the K019 corrective delta.
target={p:sha(c/p) for p in old["target_sha256"]}
for p in ["assets/tool_status.json","src/backend/display_projection.rs","src/dependencies/tool_status_parser.rs","src/dependencies/tool_presentation_dispatcher.rs"]:
    target[p]=sha(c/p)
assert len(target)==48
changed={p for p,h in target.items() if old["target_sha256"].get(p)!=h}
assert changed=={"Cargo.lock","Cargo.toml","src/backend/mod.rs","src/dependencies/mod.rs","src/backend/local_config.rs","src/dependencies/session_model_catalog.rs","assets/tool_status.json","src/backend/display_projection.rs","src/dependencies/tool_status_parser.rs","src/dependencies/tool_presentation_dispatcher.rs"}, changed
write(m/"evidence-k020/target-lock-c001.json",{"id":"CHAT-K020-C001-SCOPE","revision":old["source_revision"],"target_sha256":target})
print("Input pins",len(source),"C001 target pins",len(target))

