"""Smoke-test independent multi-call tool broker and resident terminal roles."""

import ctypes
import json
import subprocess
import sys
import time
import uuid


EXE = sys.argv[1]
FIELDS = {"source", "operation", "type", "message", "data", "causes"}


def call(module, stdin="", *args):
    return subprocess.run([EXE, "--", module, *args], input=stdin,
                          text=True, capture_output=True, timeout=8, check=False)


def schema(error):
    assert set(error) == FIELDS, error
    assert all(isinstance(error[field], str) for field in
               ("source", "operation", "type", "message")), error
    assert isinstance(error["data"], list), error
    assert isinstance(error["causes"], list), error
    for cause in error["causes"]:
        schema(cause)


# Dispatch arguments fail with the common native HHError contract.
bad = call("tool_runtime", "", "unexpected")
assert bad.returncode == 2 and not bad.stdout, bad
error = json.loads(bad.stderr)
schema(error)
assert error["operation"] == "tool_runtime_arguments"

# One-shot tool calls retain the legacy nested result envelope and error origin.
malformed = call("tool_runtime", '{"incomplete":')
assert malformed.returncode == 0 and not malformed.stderr, malformed
packet = json.loads(malformed.stdout)
inner = json.loads(packet["result"]["content"])
error = inner["results"][0]["error"]
schema(error)
assert error["source"] == "tool_runtime" and error["operation"] == "parse_input"

# The streaming variant returns a structured error without changing its format.
bad_stream = call("tool_runtime", '{"mode":"stream","version":0,"tool_definitions":[]}\n')
assert bad_stream.returncode == 1 and not bad_stream.stdout, bad_stream
stream_error = json.loads(bad_stream.stderr)["error"]
schema(stream_error)
assert stream_error["operation"] == "stream_bootstrap"

bootstrap = {
    "mode": "stream", "version": 1, "settings_path": "unused-settings.toml",
    "tool_definitions": [],
}
unknown_call = {"id": "test-unknown", "type": "function", "function": {
    "name": "not_registered", "arguments": "{}"}}
valid_stream = call("tool_runtime", "\n".join(json.dumps(item) for item in [
    bootstrap,
    {"command_id": 1, "tool_call": unknown_call},
    {"command_id": 2, "tool_call": unknown_call},
]) + "\n")
assert valid_stream.returncode == 0 and not valid_stream.stderr, valid_stream
responses = [json.loads(line) for line in valid_stream.stdout.splitlines()]
assert len(responses) == 2, valid_stream
assert [response["command_id"] for response in responses] == [1, 2], responses
for response in responses:
    error = json.loads(response["result"]["content"])["results"][0]["error"]
    schema(error)
    assert error["source"] == "tool_runtime", error

for args in ((), ("",), ("endpoint", ""), ("endpoint", "owner", "extra")):
    bad_terminal = call("terminal_runtime_v2", "", *args)
    assert bad_terminal.returncode == 2 and not bad_terminal.stdout, bad_terminal
    error = json.loads(bad_terminal.stderr)
    schema(error)
    assert error["operation"] == "terminal_runtime_v2_arguments"

# Start a real independent resident daemon and verify that a competing daemon
# cannot take over its IPC endpoint. No sandbox account or terminal is created.
endpoint = "hh-terminal-v2-multicall-" + uuid.uuid4().hex
daemon = subprocess.Popen([EXE, "--", "terminal_runtime_v2", endpoint],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    path = "\\\\.\\pipe\\" + endpoint
    for _ in range(50):
        if ctypes.windll.kernel32.WaitNamedPipeW(path, 50):
            break
        assert daemon.poll() is None, daemon.communicate()
        time.sleep(0.02)
    else:
        raise AssertionError("resident terminal endpoint never appeared")

    contender = call("terminal_runtime_v2", "", endpoint)
    assert contender.returncode == 3 and not contender.stdout, contender
    error = json.loads(contender.stderr)
    schema(error)
    assert error["operation"] == "listen_endpoint"
    assert error["source"] == "terminal_runtime_v2"
    assert error["data"][0]["exit_code"] == 3
    assert daemon.poll() is None, "the original owner must remain resident"
finally:
    if daemon.poll() is None:
        daemon.terminate()
    daemon.communicate(timeout=5)

# Production broker now supplies the owner Message Hub pipe as a second
# argument. Exercise the actual multi-call executable, not just the standalone
# terminal entry point (which would miss an argv dispatch regression).
owner = "multicall-" + uuid.uuid4().hex
owner_pipe = "\\\\.\\pipe\\hh-terminal-owner-" + owner
import hashlib
address = "terminal.delta.fixture"
endpoint = "hh-terminal-v2-" + owner + "-g-" + hashlib.sha256(
    (owner_pipe + "\0" + address).encode()).hexdigest()
hub = subprocess.Popen([EXE, "--", "message_hub_server", owner_pipe, "3"],
                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
scoped = None
try:
    def wait_pipe(path, process):
        deadline = time.monotonic() + 10
        while not ctypes.windll.kernel32.WaitNamedPipeW(path, 100):
            assert process.poll() is None, process.communicate()
            assert time.monotonic() < deadline, path
            time.sleep(0.02)

    wait_pipe(owner_pipe, hub)
    scoped = subprocess.Popen([EXE, "--", "terminal_runtime_v2", endpoint, owner_pipe],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    wait_pipe("\\\\.\\pipe\\" + endpoint, scoped)
    # A pipe may appear before owner binding finishes. Check that the process
    # actually survives initialization, then verify owner loss shuts it down.
    time.sleep(0.25)
    assert scoped.poll() is None, scoped.communicate()
    hub.terminate()
    hub.communicate(timeout=5)
    stdout, stderr = scoped.communicate(timeout=15)
    assert scoped.returncode == 0, (scoped.returncode, stdout, stderr)
    assert not ctypes.windll.kernel32.WaitNamedPipeW("\\\\.\\pipe\\" + endpoint, 100)
finally:
    for process in (scoped, hub):
        if process is not None and process.poll() is None:
            process.terminate()
            process.communicate(timeout=5)

print("MULTICALL_RUNTIME_MODULES=PASS")
