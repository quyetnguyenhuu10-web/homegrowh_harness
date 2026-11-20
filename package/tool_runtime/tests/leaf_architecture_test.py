"""Architecture regression: no tool-runtime leaf depends on a sibling leaf."""
from pathlib import Path
import re
import sys

SOURCE = Path(__file__).resolve().parents[1] / "src" / "tool_runtime"
INCLUDE = re.compile(r'^\s*#\s*include\s+"([^"]+)"', re.MULTILINE)

def category(path):
    if path.name.endswith(".shared_leaf.cpp") or path.name.endswith(".shared_leaf.h"):
        return "shared"
    if path.name.endswith(".support_public.cpp") or path.name.endswith(".public.cpp"):
        return "public"
    return "leaf"

def internal_includes(path):
    for relative in INCLUDE.findall(path.read_text(encoding="utf-8-sig")):
        target = (path.parent / relative).resolve()
        if target.is_relative_to(SOURCE.resolve()):
            yield target

def inspect():
    failures = []
    for source in SOURCE.rglob("*.cpp"):
        # main.cpp is the executable entry; all implementation belongs to the
        # owning Public runtime and its explicitly owned support groups.
        if source.name == "main.cpp":
            continue
        kind = category(source)
        if kind == "public":
            continue
        own_header = source.with_suffix(".h")
        if not own_header.exists() and source.name == "run_platform.cpp":
            own_header = source.parent.parent / "run_platform.h"
        if not own_header.exists():
            failures.append(f"{source.relative_to(SOURCE)} lacks an own header")
            continue
        source_includes = set(internal_includes(source))
        if own_header.resolve() not in source_includes:
            failures.append(f"{source.relative_to(SOURCE)} does not include its own header")
        for item in (source, own_header):
            for included in internal_includes(item):
                if included == own_header.resolve() and item == source:
                    continue
                if kind == "shared":
                    failures.append(f"{item.relative_to(SOURCE)}: shared primitive depends on {included.relative_to(SOURCE)}")
                elif not included.name.endswith(".shared_leaf.h"):
                    failures.append(f"{item.relative_to(SOURCE)}: leaf depends on non-shared {included.relative_to(SOURCE)}")
    return failures

if __name__ == "__main__":
    problems = inspect()
    if problems:
        print("\n".join(problems), file=sys.stderr)
        sys.exit(1)
    print("PASS: independent leaf includes, shared primitives and own-header pairs")
