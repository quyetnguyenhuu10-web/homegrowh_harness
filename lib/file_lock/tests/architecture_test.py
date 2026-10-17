"""Static dependency checks for the Public -> independent Leaf boundary."""

import pathlib
import re


ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
LEAVES = {"native_open", "native_read", "native_write", "native_close"}
INCLUDE = re.compile(r'^\s*#\s*include\s+"([^"]+)"', re.MULTILINE)


def includes(path):
    return set(INCLUDE.findall(path.read_text(encoding="utf-8")))


def main():
    public = SRC / "locked_file.public.cpp"
    public_text = public.read_text(encoding="utf-8")
    assert not re.search(r"\b(?:this->|impl_->file->)(?:restore|commit|close|read|write)\s*\(", public_text)

    for platform in ("windows", "linux"):
        directory = SRC / platform
        for name in LEAVES:
            header = directory / f"{name}.h"
            source = directory / f"{name}.cpp"
            assert header.is_file() and source.is_file()
            header_includes = includes(header)
            source_includes = includes(source)
            assert f"{name}.h" in source_includes, source
            for other in LEAVES - {name}:
                assert f"{other}.h" not in header_includes | source_includes, (source, other)
                assert not re.search(rf"\b{other}\s*\(", source.read_text(encoding="utf-8")), (source, other)
            assert all("support_public" not in item and ".public" not in item
                       for item in header_includes | source_includes), source

        for path in directory.glob("*shared_leaf.*"):
            assert all("native_" + name + ".h" not in includes(path)
                       for name in ("open", "read", "write", "close")), path
            assert not any("support_public" in item or ".public" in item for item in includes(path)), path
            assert not any(re.search(rf"\b{leaf}\s*\(", path.read_text(encoding="utf-8"))
                           for leaf in LEAVES), path

    support_files = list(SRC.glob("*.support_public.*"))
    for path in support_files:
        own_header = path.with_suffix(".h").name
        assert not any("support_public" in item and item != own_header
                       for item in includes(path)), path

    for path in SRC.glob("*shared_leaf.*"):
        assert not any(".shared_leaf.h" in item and item != path.with_suffix(".h").name
                       for item in includes(path)), path
        assert not any("support_public" in item or ".public" in item for item in includes(path)), path

    assert 'locked_file.rollback.support_public.h' in includes(public)
    print("file_lock architecture: PASS (no leaf-to-leaf or support-to-support edges)")


if __name__ == "__main__":
    main()
