"""End-to-end pipe execution through the real conversation-scoped terminal daemon."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

probe, config, daemon, launcher = map(lambda value: str(Path(value).resolve()), sys.argv[1:5])
owner = "hhpipe" + uuid.uuid4().hex[:20]
original = Path(config).read_text(encoding="utf-8")
original = original.replace(
    "terminal_runtime_executable = { path = '../executable/homegrowth_harness.exe', arguments = ['--', 'terminal_runtime_v2'] }",
    "terminal_runtime_executable = { path = '" + daemon.replace("\\", "/") + "', arguments = [] }",
)
original = original.replace(
    "native_terminal_launcher_executable = { path = '../executable/homegrowth_harness.exe', arguments = [] }",
    "native_terminal_launcher_executable = { path = '" + launcher.replace("\\", "/") + "', arguments = [] }",
)
if daemon.replace("\\", "/") not in original or launcher.replace("\\", "/") not in original:
    raise RuntimeError("Cannot configure isolated terminal daemon")

fd, config_copy = tempfile.mkstemp(prefix="hh-pipe-", suffix=".toml", dir=Path(config).parent)
os.close(fd)
Path(config_copy).write_text(original, encoding="utf-8")
workspace = Path(tempfile.mkdtemp(prefix="hh-pipe-terminal-"))


def call(mode, terminal_id=None):
    args = [probe, mode, owner, str(workspace), config_copy]
    if terminal_id:
        args.append(terminal_id)
    result = subprocess.run(args, capture_output=True, encoding="utf-8", errors="replace",
                            text=True, timeout=20)
    if result.returncode:
        raise AssertionError((mode, result.returncode, result.stdout, result.stderr))
    packet = json.loads(result.stdout)
    if not packet["ok"] or packet["error"] is not None:
        raise AssertionError((mode, packet))
    return packet["value"]


try:
    try:
        started = call("pipe_start")
        assert started["pty"] is False
        assert started["running"] is False
        assert started["exitCode"] == 0
        assert "REMOTE_PIPE_STDOUT" in started["stdout"]
        assert "REMOTE_PIPE_STDERR" in started["stderr"]
        listed = call("list")
        assert len(listed["terminals"]) == 1
        assert "terminals: 1\n" in listed["modelText"]
        status = call("status", started["terminalId"])
        assert status["terminalId"] == started["terminalId"]
        assert "status: exited\n" in status["modelText"]
        managed = call("manager", started["terminalId"])
        assert len(managed["commands"]) == 1
        assert "commandId: 000001\n" in managed["modelText"]
        written = call("pipe_write", started["terminalId"])
        assert written["running"] is False and written["exitCode"] == 0
        assert "REMOTE_PIPE_WRITE" in written["stdout"]
        waited_write = call("pipe_write_ignore_yield", started["terminalId"])
        assert waited_write["running"] is False and waited_write["exitCode"] == 0
        assert "PIPE_WRITE_YIELD_IGNORED" in waited_write["stdout"]
        # Executing Python/pytest-like exit(2) is a VALID TerminalRun result.
        nonzero = call("pipe_exit_nonzero", started["terminalId"])
        assert nonzero["running"] is False and nonzero["status"] == "exited"
        assert nonzero["exitCode"] == 2 and nonzero["error"] is None
        assert "PYTEST_COLLECTION_ERROR" in nonzero["stdout"]
        assert "DLL_LOAD_FAILED" in nonzero["stderr"]
        assert "exitCode: 2\n" in nonzero["modelText"]
        replayed = call("manager", started["terminalId"])
        assert any(entry["exitCode"] == 2 and entry["status"] == "completed"
                   for entry in replayed["commands"])
        closed = call("close", started["terminalId"])
        assert closed["action"] == "close"
        assert "action: close\n" in closed["modelText"]
        completed = call("pipe_ignore_yield")
        assert completed["pty"] is False and completed["running"] is False
        assert completed["exitCode"] == 0
        assert "PIPE_YIELD_IGNORED" in completed["stdout"]
        assert call("status", completed["terminalId"])["status"] == "exited"
        print("TERMINAL_PIPE_RESIDENT_COMPLETION_IGNORES_YIELD=PASS")
    finally:
        call("cleanup")
finally:
    Path(config_copy).unlink(missing_ok=True)
    # The detached daemon receives shutdown after replying to the tool.
    # Windows can briefly hold its working directory open until process exit.
    for attempt in range(150):
        try:
            shutil.rmtree(workspace)
            break
        except PermissionError:
            if attempt == 149:
                raise
            time.sleep(0.1)
