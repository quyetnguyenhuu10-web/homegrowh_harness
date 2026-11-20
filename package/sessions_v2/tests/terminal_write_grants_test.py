"""Native pipe TerminalRun: only commands spawned with the current Session grant can write outside.

Uses fresh conversation owner and disposable sibling directories. Production DB,
existing PTYs and the training workspace are never modified.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

probe, config, daemon, launcher = map(lambda s: str(Path(s).resolve()), sys.argv[1:5])
owner = "hhgrant" + uuid.uuid4().hex[:20]
source = Path(config).read_text(encoding="utf-8")
source = source.replace(
    "terminal_runtime_executable = { path = '../executable/homegrowth_harness.exe', arguments = ['--', 'terminal_runtime_v2'] }",
    "terminal_runtime_executable = { path = '" + daemon.replace("\\", "/") + "', arguments = [] }",
)
source = source.replace(
    "native_terminal_launcher_executable = { path = '../executable/homegrowth_harness.exe', arguments = [] }",
    "native_terminal_launcher_executable = { path = '" + launcher.replace("\\", "/") + "', arguments = [] }",
)
assert daemon.replace("\\", "/") in source and launcher.replace("\\", "/") in source
fd, temporary_config = tempfile.mkstemp(prefix="hh-grant-", suffix=".toml", dir=Path(config).parent)
os.close(fd)
Path(temporary_config).write_text(source, encoding="utf-8")
base = Path(tempfile.mkdtemp(prefix="hh-terminal-grant-"))
workspace, external = base / "workspace", base / "external"
workspace.mkdir()
external.mkdir()


def call(mode, *args):
    response = subprocess.run(
        [probe, mode, owner, str(workspace), temporary_config, *map(str, args)],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=35,
    )
    return response


try:
    try:
        result = call("grant_sequence", external)
        assert result.returncode == 0, (result.stdout, result.stderr)
        assert "TERMINAL_NEW_PROCESS_GRANT_ONLY=PASS" in result.stdout
        assert not any(external.iterdir()), "Native test left a write outside workspace"
        forged = call("forge_grant", external)
        assert forged.returncode == 0 and "TERMINAL_FORGED_WRITE_GRANT_DENIED=PASS" in forged.stdout, (
            forged.returncode, forged.stdout, forged.stderr)
        assert not any(external.iterdir()), "Untrusted IPC client escaped the sandbox"
        print("TERMINAL_NATIVE_WRITE_GRANT_NEXT_PROCESS_ONLY=PASS")
    finally:
        cleanup = call("cleanup")
        assert cleanup.returncode == 0, (cleanup.stdout, cleanup.stderr)
finally:
    Path(temporary_config).unlink(missing_ok=True)
    for attempt in range(150):
        try:
            shutil.rmtree(base)
            break
        except PermissionError:
            if attempt == 149:
                raise
            time.sleep(0.1)
