"""Ensure the CMake artifact layout cannot deploy standalone native EXEs."""

from pathlib import Path
import sys


def main(argv):
    root = Path(argv[1]).resolve()
    combined = Path(argv[2]).resolve()
    production = Path(argv[3]).resolve()
    debug = root / "Debug"
    configured_output = production
    assert combined == configured_output / "homegrowth_harness.exe", combined
    assert combined.is_file(), f"Configured executable is missing: {combined}"
    present = {item.name.lower() for item in production.glob("*.exe")}
    assert present <= {"homegrowth_harness.exe", "job_owner.exe"}, (
        f"Unexpected native executables in {production}: {sorted(present)}"
    )
    assert "homegrowth_harness.exe" in present, present

    for name in argv[4:]:
        target = Path(name).resolve()
        assert target.parent == debug, (
            f"Standalone target must be under {debug}, not {target}"
        )
        assert target.name.lower() != combined.name.lower(), target

    print(f"CMAKE_OUTPUT_LAYOUT_PASS aggregate={combined} standalone={debug}")


if __name__ == "__main__":
    main(sys.argv)
