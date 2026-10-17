"""Persistent native Computer Use process: per-process registration, no GUI input."""
import json
from pathlib import Path
import subprocess
import sys


def launch(executable, definitions):
    process = subprocess.Popen([str(executable), "--", "computer_use_v2", "--resident-stdin"],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, encoding="utf-8", bufsize=1)
    process.stdin.write(json.dumps({"mode": "stream", "version": 1,
                                    "tool_definitions": definitions}) + "\n")
    process.stdin.flush()
    return process


def call(process, name, argument=None):
    argument = {} if argument is None else argument
    call_id = f"{process.pid}-{name}-{call.counter}"
    call.counter += 1
    tool = {"id": call_id, "type": "function",
            "function": {"name": name, "arguments": json.dumps(argument)}}
    process.stdin.write(json.dumps({"command_id": call.counter, "tool_call": tool}) + "\n")
    process.stdin.flush()
    packet = json.loads(process.stdout.readline())
    assert packet["command_id"] == call.counter, packet
    assert packet["tool_call"]["id"] == call_id, packet
    result = packet["result"]
    assert result["tool_call_id"] == call_id
    payload = result["content"]
    if isinstance(payload, list):
        payload = next(part["text"] for part in payload if part["type"] == "input_text")
    record = json.loads(payload)["results"][0]
    return record


call.counter = 0


def stop(process):
    try:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=10)
    finally:
        process.stdin.close()
        process.stdout.close()
        process.stderr.close()


def main():
    root = Path(__file__).resolve().parents[2]
    executable = (Path(sys.argv[1]) if len(sys.argv) > 1 else
                  root / "executable/homegrowth_harness.exe").resolve()
    definitions = json.loads((root / "package/tools/src/tool_groups/computer_use.json")
                             .read_text(encoding="utf-8"))
    a = launch(executable, definitions)
    b = launch(executable, definitions)
    try:
        assert a.pid != b.pid
        assert call(a, "ComputerScanWindows")["error"]["type"] == "session_inactive"
        assert call(b, "ComputerScanWindows")["error"]["type"] == "session_inactive"
        assert call(a, "ComputerRegisterSession")["value"] == {"active": True}
        assert call(a, "ComputerScanWindows")["ok"] is True
        assert a.poll() is None
        assert call(b, "ComputerScanWindows")["error"]["type"] == "session_inactive"
        assert call(b, "ComputerRegisterSession")["value"] == {"active": True}
        assert call(b, "ComputerScanWindows")["ok"] is True
        assert call(a, "ComputerGetWindow", {"window": "99999999999"})["error"]["type"] != "session_inactive"
        assert call(a, "ComputerCancelSession")["value"] == {"active": False}
        assert call(a, "ComputerScanWindows")["error"]["type"] == "session_inactive"
        assert call(b, "ComputerScanWindows")["ok"] is True
        # Session kills the resident process *after* receiving Cancel's
        # correlated result; standalone test simulates that teardown.
        stop(a)
        assert a.poll() is not None
        a = None
        assert call(b, "ComputerCancelSession")["value"] == {"active": False}
        print("COMPUTER_USE_RESIDENT_PASS: stable PID, independent sessions, cancel disables")
    finally:
        if a is not None:
            stop(a)
        stop(b)


if __name__ == "__main__":
    main()
