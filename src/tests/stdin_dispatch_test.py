"""Verify stdin selection and original stdin-consuming module protocols."""
import json
import subprocess
import sys
import uuid

EXE = sys.argv[1]
FIELDS = {"source", "operation", "type", "message", "data", "causes"}


def run(*args, payload=b""):
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    return subprocess.run([EXE, *args], input=payload, capture_output=True, timeout=10)


def selector(module, *args):
    return (json.dumps({"module": module, "arguments": args},
                       ensure_ascii=False) + "\n").encode("utf-8")


def check_error(error):
    assert set(error) == FIELDS, error
    assert isinstance(error["data"], list) and isinstance(error["causes"], list)
    for key in ("source", "operation", "type", "message"):
        assert isinstance(error[key], str)
    for cause in error["causes"]:
        check_error(cause)


for args, payload in [
    (("--stdin",), selector("account_sandbox", "info")),
    (("--", "account_sandbox", "--stdin"), b'{"arguments":["info"]}\r\n'),
]:
    result = run(*args, payload=payload)
    assert result.returncode == 0 and result.stdout.startswith(b"account_sandbox: pid="), result

# Compare the output with legacy argv: no read-ahead of multi-line JSON.
body = b'{\n  "broken":\n'
original = run("--", "tool_runtime", payload=body)
dispatched = run("--stdin", payload=selector("tool_runtime") + body)
assert original.returncode == dispatched.returncode == 0
original_result = json.loads(original.stdout)
dispatched_result = json.loads(dispatched.stdout)
# Tool call IDs include PID/time, so compare the error body, not volatile IDs.
original_inner = json.loads(original_result["result"]["content"])
dispatched_inner = json.loads(dispatched_result["result"]["content"])
assert original_inner["results"] == dispatched_inner["results"]
error = dispatched_inner["results"][0]["error"]
check_error(error)
assert error["source"] == "tool_runtime" and error["operation"] == "parse_input"

# JSONL stream must emit two responses with distinct IDs.
bootstrap = {"mode": "stream", "version": 1, "settings_path": "unused.toml",
             "tool_definitions": []}
unknown = {"id": "unknown", "type": "function", "function": {
    "name": "unregistered", "arguments": "{}"}}
body = "".join(json.dumps(v) + "\n" for v in [
    bootstrap, {"command_id": 1, "tool_call": unknown},
    {"command_id": 2, "tool_call": unknown},
]).encode()
original = run("--", "tool_runtime", payload=body)
dispatched = run("--stdin", payload=selector("tool_runtime") + body)
assert original.returncode == dispatched.returncode == 0
packets = [json.loads(line) for line in dispatched.stdout.splitlines()]
assert [p["command_id"] for p in packets] == [1, 2]
assert [json.loads(line) for line in original.stdout.splitlines()] == packets

# Credentials and editor still own all stdin bytes following the first line.
for module, arguments, body in [
    ("credential", (), b'{"operation":"get","signature":"nonexistent"}'),
    ("edit_file", ("--toolcall-stdin",), b"{bad-json"),
]:
    original = run("--", module, *arguments, payload=body)
    dispatched = run("--stdin", payload=selector(module, *arguments) + body)
    assert original.returncode == dispatched.returncode
    assert json.loads(original.stdout) == json.loads(dispatched.stdout), (original.stdout, dispatched.stdout)
    check_error(json.loads(dispatched.stdout)["error"])

# Live file_lock JSONL requests must work after the selector is consumed.
worker = subprocess.Popen([EXE, "--stdin"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    worker.stdin.write(selector("file_lock"))
    worker.stdin.flush()
    worker.stdin.write(b'{"operation":"read"}\n')
    worker.stdin.flush()
    first = json.loads(worker.stdout.readline())
    check_error(first["error"])
    assert first["error"]["type"] == "state_error"
    worker.stdin.write(b'{"operation":"close"}\n')
    worker.stdin.flush()
    second = json.loads(worker.stdout.readline())
    # Closing without opening a file is a module-level state error, not a
    # dispatcher failure. Both replies prove the JSONL stream survived.
    check_error(second["error"])
    assert second["error"]["type"] == "state_error"
    worker.stdin.close()
    assert worker.wait(timeout=5) == 0
finally:
    if worker.poll() is None:
        if not worker.stdin.closed:
            worker.stdin.close()
        worker.wait(timeout=5)
    worker.stdout.close()
    worker.stderr.close()

for module in ("session_runtime_v2",):
    endpoint = "hh-session-runtime-" + uuid.uuid4().hex
    original = run("--", module, endpoint)
    dispatched = run("--stdin", payload=selector(module, endpoint))
    assert original.returncode == dispatched.returncode == 1
    assert json.loads(original.stderr) == json.loads(dispatched.stderr)
    check_error(json.loads(dispatched.stderr))

for payload in (b"", b"\n", b"{bad-json}\n",
                b'{"module":"credential","arguments":[5]}\n',
                b'{"module":"credential","unexpected":true}\n'):
    invalid = run("--stdin", payload=payload)
    assert invalid.returncode != 0 and not invalid.stdout
    error = json.loads(invalid.stderr)
    check_error(error)
    assert error["operation"] == "stdin_dispatch", (payload, error)

invalid = run("--", "credential", "--stdin", payload=selector("tool_runtime"))
assert invalid.returncode != 0 and not invalid.stdout
check_error(json.loads(invalid.stderr))
print("MULTICALL_STDIN_DISPATCH=PASS")
