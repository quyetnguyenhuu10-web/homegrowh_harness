#!/usr/bin/env python3
"""Enforce independent leaves and explicit Windows/Linux source separation."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"

PLATFORM_LEAVES = {
    "transport_listen", "transport_accept", "transport_connect",
    "transport_read", "transport_write", "transport_interrupt",
}
for platform in ("windows", "linux"):
    for name in PLATFORM_LEAVES:
        source = SRC / platform / (name + ".cpp")
        assert source.is_file(), source
        text = source.read_text(encoding="utf-8")
        header = source.with_suffix(".h")
        assert header.is_file(), header
        assert re.search(r'#include\s+"' + name + r'\.h"', text), source

owned = [file for file in SRC.rglob("*.cpp") if ".public." not in file.name
         and ".support_public." not in file.name and ".shared_leaf." not in file.name]
for source in owned:
    content = source.read_text(encoding="utf-8")
    leaf_name = source.stem + ".h"
    headers = re.findall(r'#include\s+"([^"]+)"', content)
    for header in headers:
        basename = Path(header).name
        assert basename == leaf_name or basename.endswith(".shared_leaf.h"), (
            f"Leaf {source} includes another leaf: {header}"
        )
    assert not re.search(r'\b(?:client_command|transport_read|transport_write)\s*\(', content) or (
        source.stem in {"transport_read", "transport_write"}
    ), f"Unexpected cross-leaf call in {source}"

# The hub must remain binary-only; JSON/CBOR belongs to each application's
# payload codec, not to this addressed transport library.
for source in [*ROOT.rglob("*.cpp"), *ROOT.rglob("*.h")]:
    content = source.read_text(encoding="utf-8")
    assert not re.search(r"nlohmann|\bjson\b|\.dump\s*\(|\.parse\s*\(",
                         content, re.IGNORECASE), f"Nonbinary codec in {source}"
assert "nlohmann_json" not in (ROOT / "CMakeLists.txt").read_text(encoding="utf-8")

cmake = (ROOT / "CMakeLists.txt").read_text(encoding="utf-8")
assert "if(WIN32)" in cmake and "elseif(CMAKE_SYSTEM_NAME STREQUAL \"Linux\")" in cmake
assert all("src/windows/" + x + ".cpp" in cmake for x in PLATFORM_LEAVES)
assert all("src/linux/" + x + ".cpp" in cmake for x in PLATFORM_LEAVES)
print("message_hub_architecture: PASS")
