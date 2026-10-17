"""End-to-end registration across separate native subprocesses of one Tool Runtime.

No mouse or keyboard events are generated: only scan_windows and invalid HWND.
"""
import json
from pathlib import Path
import subprocess
import sys


def content(result):
    data = result["result"]["content"]
    if isinstance(data, list):
        data = next(p["text"] for p in data if p["type"] == "input_text")
    data = json.loads(data)
    # Tool Runtime may project one native result through an outer wrapper.
    for _ in range(4):
        if not isinstance(data, dict) or not isinstance(data.get("results"), list):
            return data
        first = data["results"][0]
        if first["ok"] is False:
            return {"error": first["error"]}
        data = first["value"]
    return data


def error_types(error):
    return [error["type"], *(item for cause in error.get("causes", [])
                             for item in error_types(cause))]


def run_worker(exe, definitions, settings, calls):
    proc = subprocess.Popen([str(exe), "--", "tool_runtime"],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, encoding="utf-8")
    assert proc.stdin is not None and proc.stdout is not None
    bootstrap = {
        "mode": "stream", "version": 1, "settings_path": str(settings),
        "tool_definitions": definitions,
    }
    try:
        proc.stdin.write(json.dumps(bootstrap) + "\n")
        proc.stdin.flush()
        responses = []
        for index, (name, arguments) in enumerate(calls, 1):
            call = {"id": f"lifecycle-{index}", "type": "function", "function": {
                "name": name, "arguments": json.dumps(arguments),
            }}
            proc.stdin.write(json.dumps({"command_id": index, "tool_call": call}) + "\n")
            proc.stdin.flush()
            reply = json.loads(proc.stdout.readline())
            assert reply["command_id"] == index, reply
            assert reply["result"]["tool_call_id"] == call["id"], reply
            responses.append(content(reply))
        return responses
    finally:
        proc.stdin.close()
        proc.wait(timeout=20)
        assert proc.returncode == 0, proc.stderr.read() if proc.stderr else "exit"
        if proc.stdout:
            proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()


def main():
    root = Path(__file__).resolve().parents[2]
    exe = (Path(sys.argv[1]) if len(sys.argv) > 1 else
           root / "executable/homegrowth_harness.exe").resolve()
    definitions = json.loads((root / "package/tools/src/tool_groups/computer_use.json")
                             .read_text(encoding="utf-8"))
    settings = root / "configs/runtimev2.toml"
    names = [entry["function"]["name"] for entry in definitions]
    assert names[:2] == ["ComputerRegisterSession", "ComputerCancelSession"], names

    # Session initially inactive, registered calls work across different
    # Computer Use child processes, cancellation disables future child calls.
    replies = run_worker(exe, definitions, settings, [
        ("ComputerScanWindows", {}),
        ("ComputerRegisterSession", {}),
        ("ComputerScanWindows", {"visible_only": True}),
        ("ComputerRegisterSession", {}),
        ("ComputerCancelSession", {}),
        ("ComputerScanWindows", {}),
        ("ComputerCancelSession", {}),
        ("ComputerRegisterSession", {}),
        ("ComputerGetWindow", {"window": "99999999999"}),
        ("ComputerCancelSession", {}),
    ])
    assert "session_inactive" in error_types(replies[0]["error"]), replies[0]
    assert replies[1]["active"] is True, replies[1]
    assert isinstance(replies[2], list), replies[2]
    assert replies[3]["active"] is True, replies[3]
    assert replies[4]["active"] is False, replies[4]
    assert "session_inactive" in error_types(replies[5]["error"]), replies[5]
    assert replies[6]["active"] is False, replies[6]
    assert replies[7]["active"] is True, replies[7]
    assert "session_inactive" not in error_types(replies[8]["error"]), replies[8]
    assert replies[9]["active"] is False, replies[9]

    # A fresh Tool Runtime process must not inherit the previous registration.
    fresh = run_worker(exe, definitions, settings, [("ComputerScanWindows", {})])
    assert "session_inactive" in error_types(fresh[0]["error"]), fresh
    print("COMPUTER_USE_SESSION_LIFECYCLE_PASS: register, persistent owner, cancel, isolate worker")


if __name__ == "__main__":
    main()
