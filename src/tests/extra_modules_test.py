"""Exercise the opt-in multi-call credential and terminal_session contracts."""

import json
import subprocess
import sys


EXE = sys.argv[1]
FIELDS = {"source", "operation", "type", "message", "data", "causes"}


def call(module, data="", *args):
    return subprocess.run([EXE, "--", module, *args], input=data,
                          text=True, capture_output=True, check=False)


def error_shape(error):
    assert set(error) == FIELDS, error
    assert all(isinstance(error[key], str) for key in
               ("source", "operation", "type", "message")), error
    assert isinstance(error["data"], list), error
    assert isinstance(error["causes"], list), error


# Arguments rejected by the dispatcher use HHError rather than free-form text.
wrong_args = call("credential", "", "unexpected")
assert wrong_args.returncode == 2, wrong_args
assert not wrong_args.stdout, wrong_args
error = json.loads(wrong_args.stderr)
error_shape(error)
assert error["operation"] == "credential_arguments"
assert error["type"] == "invalid_argument"

# Preserve the original credential protocol, including no secret echo.
secret = "never-echo-this-value"
invalid = call("credential", '{"operation":"set","signature":"key","value":"' + secret)
assert invalid.returncode == 0 and not invalid.stderr, invalid
parsed = json.loads(invalid.stdout)
assert parsed["value"] is None
error_shape(parsed["error"])
assert parsed["error"]["operation"] == "parse_input"
assert parsed["error"]["type"] == "protocol_error"
assert secret not in invalid.stdout and secret not in invalid.stderr

forbidden = call("credential", json.dumps({"operation": "get", "signature": "dummy"}))
assert forbidden.returncode == 0 and not forbidden.stderr, forbidden
parsed = json.loads(forbidden.stdout)
assert parsed["value"] is None
error_shape(parsed["error"])
assert parsed["error"]["operation"] == "dispatch"

exists = call("credential", json.dumps({
    "operation": "exists", "signature": "hh/multicall-smoke-probe"
}))
assert exists.returncode == 0 and not exists.stderr, exists
parsed = json.loads(exists.stdout)
assert isinstance(parsed["value"], bool)
error_shape(parsed["error"])
assert parsed["error"]["type"] == "success"
assert parsed["error"]["operation"] == "exists"

# Invalid bootstrap must fail before creating a terminal or named pipe.
for bootstrap in ((), ("{not-json",), (json.dumps({"endpoint": ""}),)):
    worker = call("terminal_session", "", *bootstrap)
    assert worker.returncode == 1 and not worker.stdout, worker
    parsed = json.loads(worker.stderr)
    error_shape(parsed["error"])
    assert parsed["error"]["source"] == "terminal_session"
    assert parsed["error"]["operation"] == "start_terminal_session"

print("MULTICALL_EXTRA_MODULES=PASS")
