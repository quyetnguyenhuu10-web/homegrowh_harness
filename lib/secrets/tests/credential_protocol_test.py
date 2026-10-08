import json
import subprocess
import sys


EXECUTABLE = sys.argv[1]


def invoke(raw: str) -> dict:
    process = subprocess.run(
        [EXECUTABLE],
        input=raw,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if process.returncode != 0:
        raise AssertionError(
            f"credential exited {process.returncode}: {process.stderr}"
        )
    if process.stderr:
        raise AssertionError(f"credential wrote stderr: {process.stderr}")
    return json.loads(process.stdout)


def require_error(result: dict) -> dict:
    assert result["value"] is None
    error = result["error"]
    assert set(error) == {
        "source", "operation", "type", "message", "data", "causes"
    }
    assert isinstance(error["data"], list)
    assert isinstance(error["causes"], list)
    return error


def require_success(result: dict, expected_value) -> dict:
    assert result["value"] is expected_value
    error = result["error"]
    assert set(error) == {
        "source", "operation", "type", "message", "data", "causes"
    }
    assert error["type"] == "success"
    assert isinstance(error["data"], list)
    assert isinstance(error["causes"], list)
    return error


malformed_secret = "must-not-echo-this-secret"
malformed = invoke(
    '{"operation":"set","signature":"openai/default","value":"'
    + malformed_secret
)
malformed_error = require_error(malformed)
assert malformed_error["source"] == "credential_runtime"
assert malformed_error["operation"] == "parse_input"
assert malformed_error["type"] == "protocol_error"
assert malformed_secret not in json.dumps(malformed)

forbidden = invoke(json.dumps({
    "operation": "get",
    "signature": "openai/default",
}))
forbidden_error = require_error(forbidden)
assert forbidden_error["source"] == "credential_runtime"
assert forbidden_error["operation"] == "dispatch"
assert forbidden_error["type"] == "validation_error"

secret = "fixture-secret-that-must-not-be-returned"
native = invoke(json.dumps({
    "operation": "set",
    "signature": "",
    "value": secret,
}))
native_error = require_error(native)
assert native_error["source"] == "secrets"
assert native_error["operation"] == "set"
assert native_error["type"] == "validation_error"
assert native_error["data"][0]["field"] == "signature"
assert secret not in json.dumps(native)

confirmed = invoke(json.dumps({
    "operation": "set",
    "signature": "hh/protocol-test-success",
    "value": "protocol-success-secret",
}))
confirmed_error = require_success(confirmed, True)
assert confirmed_error["source"] == "secrets"
assert confirmed_error["operation"] == "set"
assert confirmed_error["data"] == [{"signature": "hh/protocol-test-success"}]
assert "protocol-success-secret" not in json.dumps(confirmed)

cleanup = invoke(json.dumps({
    "operation": "erase",
    "signature": "hh/protocol-test-success",
}))
cleanup_error = require_success(cleanup, True)
assert cleanup_error["source"] == "secrets"
assert cleanup_error["operation"] == "erase"

print("credential stdin/stdout and error contract tests passed")
