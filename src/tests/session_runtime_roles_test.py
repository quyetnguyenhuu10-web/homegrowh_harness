"""Validate Session V2 and rejection of retired V1 roles without a Host."""

import json
import pathlib
import subprocess
import sys
import uuid


FIELDS = {"source", "operation", "type", "message", "data", "causes"}


def invoke(executable, *arguments):
    return subprocess.run([str(executable), *arguments], capture_output=True,
                          encoding="utf-8", errors="replace", text=True,
                          timeout=10, check=False)


def assert_error(output):
    error = json.loads(output)
    assert set(error) == FIELDS, error
    assert isinstance(error["data"], list), error
    assert isinstance(error["causes"], list), error
    return error


def test_role(executable, standalone, role):
    invalid = invoke(executable, "--", role)
    assert invalid.returncode == 2, (role, invalid)
    rejected = assert_error(invalid.stderr)
    assert rejected["type"] == "invalid_argument", rejected
    assert rejected["operation"] == role + "_arguments", rejected

    # Both variants must forward the original IPC error, not replace it with
    # a generic exit code. This probe never starts a live Session.
    # Exercise the real Message Hub connection failure, not the earlier
    # runtime-identity validation guard.
    endpoint = "hh-session-runtime-" + uuid.uuid4().hex
    native = invoke(standalone, endpoint)
    combined = invoke(executable, "--", role, endpoint)
    assert native.returncode == combined.returncode == 1, (native, combined)
    original_error = assert_error(native.stderr)
    received_error = assert_error(combined.stderr)
    assert received_error == original_error, (role, original_error, received_error)
    assert received_error["source"] == "message_hub", received_error
    assert received_error["operation"] == "connect", received_error
    assert not combined.stdout, combined


def test_removed_v1_roles(executable):
    for role in ("session_runtime", "sessions_loop"):
        rejected = invoke(executable, "--", role)
        assert rejected.returncode == 2, (role, rejected)
        error = assert_error(rejected.stderr)
        assert error["operation"] == "dispatch", (role, error)
        assert error["type"] == "invalid_argument", (role, error)


def main():
    executable = pathlib.Path(sys.argv[1]).resolve()
    v2 = pathlib.Path(sys.argv[2]).resolve()
    test_removed_v1_roles(executable)
    test_role(executable, v2, "session_runtime_v2")
    help_text = invoke(executable, "--help")
    assert help_text.returncode == 0
    assert "session_runtime_v2" in help_text.stdout
    assert "  session_runtime " not in help_text.stdout
    assert "sessions_loop" not in help_text.stdout
    print("MULTICALL_SESSION_RUNTIMES=PASS")


if __name__ == "__main__":
    main()
