"""Check EventPort's owned include graph without external parser dependencies."""

from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest


INCLUDE = re.compile(r'^\s*#\s*include\s*[<"]([^>"]+)[>"]', re.MULTILINE)
PUBLIC_SUFFIXES = (".public.h", ".public.cpp", ".support_public.h", ".support_public.cpp")
LIBRARY = Path(__file__).resolve().parents[1]


def owned_header(root, source, name):
    for candidate in (source.parent / name, root / "src" / name, root / "include" / name):
        resolved = candidate.resolve()
        if resolved.is_relative_to(root) and resolved.is_file():
            return resolved
    return None


def check_includes(library):
    root = library.resolve()
    source_root = root / "src"
    error_root = source_root / "error"
    problems = []
    for source in sorted(source_root.rglob("*")):
        if not source.is_file() or source.suffix not in (".h", ".cpp"):
            continue
        if source.name.endswith(PUBLIC_SUFFIXES):
            continue
        schema = source.is_relative_to(error_root)
        own_header = source.with_suffix(".h") if source.suffix == ".cpp" else None
        if not schema and not source.with_suffix(".cpp").is_file():
            problems.append(f"{source.relative_to(root)}: leaf has no implementation pair")
        if own_header is not None and not schema and not own_header.is_file():
            problems.append(f"{source.relative_to(root)}: leaf has no header pair")
        includes_own = False
        for name in INCLUDE.findall(source.read_text(encoding="utf-8")):
            target = owned_header(root, source, name)
            if target is None:
                continue
            if target == own_header:
                includes_own = True
            if target.is_relative_to(error_root) or target == own_header:
                continue
            problems.append(f"{source.relative_to(root)} -> {target.relative_to(root)}")
        if own_header is not None and not schema and not includes_own:
            problems.append(f"{source.relative_to(root)}: does not include its own header")
    umbrella = root / "include" / "event_port"
    if umbrella.is_file():
        for name in INCLUDE.findall(umbrella.read_text(encoding="utf-8")):
            target = owned_header(root, umbrella, name)
            if target is not None and not target.is_relative_to(error_root):
                problems.append(f"public umbrella exposes {target.relative_to(root)}")
    return problems


class LeafIsolationTests(unittest.TestCase):
    def test_real_library(self):
        self.assertEqual(check_includes(LIBRARY), [])

    def test_direct_and_hidden_internal_dependencies_are_rejected(self):
        cases = {
            "implementation_to_leaf": ("src/a.cpp", '#include "a.h"\n#include "b.h"\n'),
            "header_to_leaf": ("src/a.h", '#include "b.h"\n'),
            "implementation_to_public": ("src/a.cpp", '#include "a.h"\n#include "port.public.h"\n'),
            "hidden_through_schema": ("src/error/schema.h", '#include "../b.h"\n'),
            "public_umbrella_to_leaf": ("include/event_port", '#include "../src/b.h"\n'),
            "missing_own_header_include": ("src/a.cpp", '#include <string>\n'),
        }
        for name, (path, content) in cases.items():
            with self.subTest(name=name), TemporaryDirectory(prefix="event-port-leaf-") as folder:
                root = Path(folder)
                files = {
                    "src/a.h": '#include "error/schema.h"\n',
                    "src/a.cpp": '#include "a.h"\n',
                    "src/b.h": "#pragma once\n",
                    "src/b.cpp": '#include "b.h"\n',
                    "src/port.public.h": '#include "b.h"\n',
                    "src/error/schema.h": "#pragma once\n",
                    "include/event_port": '#include "../src/error/schema.h"\n',
                }
                for relative, initial in files.items():
                    target = root / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(initial, encoding="utf-8")
                self.assertEqual(check_includes(root), [])
                (root / path).write_text(content, encoding="utf-8")
                self.assertTrue(check_includes(root), name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
