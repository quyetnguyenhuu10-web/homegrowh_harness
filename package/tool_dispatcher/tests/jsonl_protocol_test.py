"""Prove the resident broker applies init-defined tool admission and correlated errors."""

import json
import subprocess
import sys


def run(packets):
    binary = sys.argv[1]
    args = [binary, "--", "tool_dispatcher"] if len(sys.argv) > 4 and sys.argv[4] == "multicall" else [binary]
    with subprocess.Popen(
        args,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",
    ) as child:
        lines = "".join(json.dumps(packet) + "\n" for packet in packets)
        output, stderr = child.communicate(lines, timeout=15)
        if child.returncode != 0:
            raise AssertionError(f"dispatcher exited {child.returncode}: {stderr}; {output}")
        return [json.loads(line) for line in output.splitlines() if line.strip()]


def six_field_error(error):
    assert set(error) == {"source", "operation", "type", "message", "data", "causes"}, error
    assert isinstance(error["data"], list), error
    assert isinstance(error["causes"], list), error
    for cause in error["causes"]:
        six_field_error(cause)


def main():
    workspace, runtime = sys.argv[2:4]
    packet = {
        "version": 1,
        "operation": "init",
        "workspace_path": workspace,
        "runtime_path": runtime,
        "network_access": "none",
        "workspace_read_only": False,
        "host_loopback": False,
        "write_paths": [],
        "filesystem_permissions": [],
        "tool_definitions": [
            {"type": "function", "function": {"name": "AllowedOnly"}},
            {"type": "function", "function": {"name": "ComputerCancelSession"}},
        ],
        "tool_result_timeout_ms": 2000,
        "terminal_owner_id": "",
        "conversation_id": "",
        "terminal_delta_endpoint": "",
        "terminal_delta_address": "",
    }
    policy = {key: packet[key] for key in (
        "network_access", "workspace_read_only", "host_loopback",
        "write_paths", "filesystem_permissions", "tool_definitions",
    )}
    malformed_policy = dict(policy, write_paths=["relative-path"])
    updated_policy = dict(policy, tool_definitions=[
        {"type": "function", "function": {"name": "ComputerCancelSession"}},
        {"type": "function", "function": {"name": "ComputerMovePoint"}},
    ])

    def execute(request_id, call_id, name):
        return {"version": 1, "id": request_id, "operation": "execute",
                "call": {"type": "function", "id": call_id,
                         "function": {"name": name, "arguments": "{}"}},
                "trusted_unsandboxed": False}

    outputs = run([
        packet,
        execute("request-42", "model-call-7", "NotAdvertised"),
        execute("request-43", "model-call-8", "ComputerCancelSession"),
        {"version": 1, "id": "bad-policy", "operation": "reconfigure", **malformed_policy},
        execute("request-44", "model-call-9", "ComputerCancelSession"),
        {"version": 1, "id": "good-policy", "operation": "reconfigure", **updated_policy},
        execute("request-45", "model-call-10", "AllowedOnly"),
        execute("request-46", "model-call-11", "ComputerCancelSession"),
        execute("request-47", "model-call-12", "ComputerMovePoint"),
        {"version": 1, "id": "mcp-request-12", "operation": "mcp",
         "request": {"method": "unknown"}, "mcp_endpoint": "x",
         "mcp_address": "y", "timeout_ms": 100},
        {"version": 1, "id": "finish-request", "operation": "finish"},
        {"version": 1, "id": "close-request", "operation": "close"},
    ])
    assert outputs[0] == {"version": 1, "operation": "ready", "error": None}, outputs
    rejected = outputs[1]
    assert rejected["id"] == "request-42" and rejected["result"] is None, rejected
    assert rejected["error"]["type"] == "validation_error", rejected
    assert "NotAdvertised" in rejected["error"]["message"], rejected
    six_field_error(rejected["error"])
    def assert_native(index, request_id, call_id):
        native = outputs[index]
        assert native["id"] == request_id and native["error"] is None, native
        result = native["result"]
        assert result["tool_call"]["id"] == call_id, native
        assert result["result_message"]["tool_call_id"] == call_id, native
        assert result["result_message"]["role"] == "tool", native
        content = json.loads(result["result_message"]["content"])
        assert content["call_id"] == call_id and content["results"][0]["ok"] is True, native

    assert_native(2, "request-43", "model-call-8")
    invalid_policy_response = outputs[3]
    assert invalid_policy_response["id"] == "bad-policy", invalid_policy_response
    assert invalid_policy_response["operation"] == "reconfigured", invalid_policy_response
    assert invalid_policy_response["error"]["type"] == "validation_error", invalid_policy_response
    six_field_error(invalid_policy_response["error"])
    assert_native(4, "request-44", "model-call-9")
    assert outputs[5] == {"version": 1, "id": "good-policy", "operation": "reconfigured", "error": None}, outputs
    withdrawn = outputs[6]
    assert withdrawn["id"] == "request-45" and withdrawn["error"]["type"] == "validation_error", withdrawn
    six_field_error(withdrawn["error"])
    assert_native(7, "request-46", "model-call-11")
    added = outputs[8]
    assert added["id"] == "request-47" and added["error"] is None, added
    assert added["result"]["tool_call"]["id"] == "model-call-12", added
    assert added["result"]["result_message"]["tool_call_id"] == "model-call-12", added
    inactive = json.loads(added["result"]["result_message"]["content"])
    assert inactive["call_id"] == "model-call-12", added
    assert inactive["results"][0]["ok"] is False, added
    assert inactive["results"][0]["error"]["type"] == "session_inactive", added
    mcp = outputs[9]
    assert mcp["id"] == "mcp-request-12" and mcp["result"] is None, mcp
    six_field_error(mcp["error"])
    assert outputs[10] == {"version": 1, "id": "finish-request", "operation": "finished", "error": None}, outputs
    assert outputs[11] == {"version": 1, "id": "close-request", "operation": "closed", "error": None}, outputs

    failed = dict(packet)
    failed.pop("workspace_path")
    bad = run([failed, {"version": 1, "operation": "close"}])
    assert bad[0]["operation"] == "ready" and bad[0]["error"]["type"] == "validation_error", bad
    six_field_error(bad[0]["error"])
    assert bad[1]["error"]["type"] == "validation_error", bad
    # Root DB paths and Chat Workspace log paths are never admissible as
    # dispatcher JSONL fields, even when they are empty.
    for prohibited in ("terminal_log_directory", "conversation_db_path"):
        injected = dict(packet, **{prohibited: ""})
        rejected = run([injected])
        assert len(rejected) == 1 and rejected[0]["operation"] == "ready", rejected
        assert rejected[0]["error"]["type"] == "validation_error", rejected
        six_field_error(rejected[0]["error"])
    print("tool_dispatcher JSONL init/admission/native/reconfigure/MCP/finish/close: PASS")


if __name__ == "__main__":
    main()
