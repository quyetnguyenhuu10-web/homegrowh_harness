"""Live Session V2 resident Terminal contract using the multi-call runtime.

Usage: python multicall_resident_test.py <terminal_resident_probe.exe> <runtimev2.toml>
The fixture uses a fresh owner and temporary workspace; it never connects to
or stops an existing user's conversation owner.
"""

import json
import pathlib
import subprocess
import sys
import tempfile
import uuid


PROBE = str(pathlib.Path(sys.argv[1]).resolve())
CONFIG = str(pathlib.Path(sys.argv[2]).resolve())
OWNER = "hhmulticall" + uuid.uuid4().hex


def invoke(operation, workspace, terminal_id=None):
    command = [PROBE, operation, OWNER, str(workspace), CONFIG]
    if terminal_id is not None:
        command.append(terminal_id)
    result = subprocess.run(command, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=20)
    assert result.stdout.strip(), (command, result.returncode, result.stderr)
    data = json.loads(result.stdout)
    assert result.returncode == 0 and data["ok"] and data["error"] is None, (
        command, result.returncode, data, result.stderr)
    return data["value"]


def main():
    with tempfile.TemporaryDirectory(prefix="hh-multicall-terminal-") as folder:
        workspace = pathlib.Path(folder).resolve()
        try:
            assert invoke("list", workspace)["terminals"] == []
            started = invoke("start", workspace)
            terminal_id = started["terminalId"]
            assert started["running"] is True and started["interactive"] is True

            # Each probe call creates/closes its own client process. The PTY
            # must survive these Session-like client disconnects.
            status = invoke("status", workspace, terminal_id)
            assert status["running"] is True and status["terminalId"] == terminal_id
            items = invoke("list", workspace)["terminals"]
            assert len(items) == 1 and items[0]["terminalId"] == terminal_id

            resized = invoke("resize", workspace, terminal_id)
            assert resized["action"] == "resize" and resized["running"] is True
            read = invoke("read", workspace, terminal_id)
            assert read["action"] == "read" and read["terminalId"] == terminal_id

            killed = invoke("kill", workspace, terminal_id)
            assert killed["action"] == "kill" and killed["killed"] is True
            status = invoke("status", workspace, terminal_id)
            assert status["running"] is False and status["status"] == "killed"
            print("MULTICALL_RESIDENT_CBOR_PSEC_LIFETIME_RESIZE_READ_KILL=PASS")
        finally:
            # Only this test's UUID owner is shut down; no production daemon.
            try:
                stopped = invoke("cleanup", workspace)
                assert stopped["stopped"] is True
            except Exception as error:
                print("MULTICALL_RESIDENT_CLEANUP_FAILED:", error, file=sys.stderr)
                raise


if __name__ == "__main__":
    main()
