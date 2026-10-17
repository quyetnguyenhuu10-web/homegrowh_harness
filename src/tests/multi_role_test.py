"""Standalone multi-call executable regression test (no Host/Session imports)."""

import json
import pathlib
import subprocess
import sys
import tempfile

HHERROR_FIELDS = {"source", "operation", "type", "message", "data", "causes"}


def invoke(exe, *args, input_text=""):
    return subprocess.run([exe, *args], input=input_text, text=True, encoding="utf-8",
                          capture_output=True, timeout=15, check=False)


def read_reply(child, **payload):
    child.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
    child.stdin.flush()
    line = child.stdout.readline()
    assert line, "File lock process exited unexpectedly"
    result = json.loads(line)
    assert set(result) == {"value", "error"}, result
    if result["error"] is not None:
        assert set(result["error"]) == HHERROR_FIELDS, result
    return result


def shell_test(exe):
    toolcall = {
        "version": 1, "tool": "Shell",
        "arguments": {"requests": [
            {"command": "echo HH_MULTIMAIN_SHELL_OK", "description": "Multi-main test", "shell": "cmd"}
        ]},
    }
    result = invoke(exe, "--", "shell_tool", "--toolcall-stdin",
                    input_text=json.dumps(toolcall))
    assert result.returncode == 0, result.stderr
    parsed = json.loads(result.stdout)
    assert "HH_MULTIMAIN_SHELL_OK" in parsed["output"], parsed
    assert parsed["metadata"]["exitCode"] == 0, parsed
    invalid = invoke(exe, "--", "shell_tool", "--toolcall-stdin",
                     input_text="not-json")
    assert invalid.returncode == 0
    error = json.loads(invalid.stdout)["error"]
    assert set(error) == HHERROR_FIELDS, error


def file_lock_test(exe):
    with tempfile.TemporaryDirectory(prefix="hh-multi-main-") as folder:
        target = pathlib.Path(folder) / "tệp-thử.json"
        original = '{"unicode":"☃"}'
        target.write_text(original, encoding="utf-8")

        def start():
            return subprocess.Popen([exe, "--", "file_lock"],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True,
                                    encoding="utf-8", bufsize=1)

        first, second = start(), start()
        try:
            assert read_reply(first, operation="read")["error"]["type"] == "state_error"
            assert read_reply(first, operation="open", path=str(target))["error"] is None
            assert read_reply(first, operation="read")["value"] == original
            assert read_reply(second, operation="open", path=str(target))["error"]["type"] == "system_error"
            assert read_reply(first, operation="write", text="temporary")["error"] is None
            assert target.read_text(encoding="utf-8") == "temporary"
            assert read_reply(first, operation="close")["error"] is None
            assert first.wait(timeout=5) == 0
            assert target.read_text(encoding="utf-8") == original
            assert read_reply(second, operation="open", path=str(target))["error"] is None
            assert read_reply(second, operation="write", text="committed")["error"] is None
            assert read_reply(second, operation="commit")["error"] is None
            assert read_reply(second, operation="close")["error"] is None
            assert second.wait(timeout=5) == 0
            assert target.read_text(encoding="utf-8") == "committed"
        finally:
            for child in (first, second):
                if child.poll() is None:
                    child.stdin.close()
                    child.wait(timeout=5)


def main(exe):
    help_result = invoke(exe, "--help")
    assert help_result.returncode == 0
    assert "shell_tool" in help_result.stdout and "file_lock" in help_result.stdout
    first = invoke(exe, "--", "account_sandbox", "info")
    second = invoke(exe, "--", "account_sandbox", "info")
    assert first.returncode == second.returncode == 0
    assert first.stdout.startswith("account_sandbox: pid=")
    assert first.stdout != second.stdout, "Each invocation must have a distinct PID"
    shell_test(exe)
    file_lock_test(exe)
    print("homegrowth_harness independent roles: PASS")


if __name__ == "__main__":
    main(str(pathlib.Path(sys.argv[1]).resolve()))
