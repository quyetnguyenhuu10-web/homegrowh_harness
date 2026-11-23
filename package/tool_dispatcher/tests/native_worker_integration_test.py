"""Exercise a genuine sandboxed ToolWorker without linking Session."""

import json
from pathlib import Path
import subprocess
import sys


def main():
    binary, workspace, runtime = sys.argv[1:4]
    root = Path(workspace)
    definitions = json.loads(
        (root / "package/tools/src/tool_groups/standard.json").read_text(encoding="utf-8")
    )
    native_read = next(item for item in definitions if item["function"]["name"] == "read")
    init = {
        "version": 1,
        "operation": "init",
        "workspace_path": workspace,
        "runtime_path": runtime,
        "network_access": "none",
        "workspace_read_only": False,
        "host_loopback": False,
        "write_paths": [],
        "filesystem_permissions": [],
        "tool_definitions": [native_read],
        "tool_result_timeout_ms": 30000,
        "terminal_owner_id": "",
        "conversation_id": "",
        "terminal_delta_endpoint": "",
        "terminal_delta_address": "",
    }
    execute = {
        "version": 1,
        "id": "wire-read-1",
        "operation": "execute",
        "call": {
            "type": "function",
            "id": "model-read-1",
            "function": {
                "name": "read",
                "arguments": json.dumps({"reads": [{"filePath": "AGENTS.md", "limit": 2}]}),
            },
        },
        "trusted_unsandboxed": False,
    }
    frames = [
        init,
        execute,
        {"version": 1, "id": "finish-native", "operation": "finish"},
        {"version": 1, "id": "close-native", "operation": "close"},
    ]
    with subprocess.Popen(
        [binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace",
    ) as process:
        output, stderr = process.communicate(
            "".join(json.dumps(frame) + "\n" for frame in frames), timeout=38
        )
        assert process.returncode == 0, (process.returncode, stderr, output)

    replies = [json.loads(line) for line in output.splitlines() if line.strip()]
    replies = [reply for reply in replies if reply.get("operation") != "event"]
    assert replies[0] == {"version": 1, "operation": "ready", "error": None}, replies
    native = replies[1]
    assert native["id"] == "wire-read-1" and native["error"] is None, native
    result = native["result"]
    assert result["tool_call"]["id"] == "model-read-1", native
    assert result["result_message"]["tool_call_id"] == "model-read-1", native
    content = json.loads(result["result_message"]["content"])
    assert content["call_id"] == "model-read-1", content
    assert content["results"][0]["ok"] is True, content
    read = content["results"][0]["value"]["results"][0]
    assert read["ok"] is True and "AGENTS.md" in read["output"], read
    assert replies[2] == {"version": 1, "id": "finish-native", "operation": "finished", "error": None}, replies
    assert replies[3] == {"version": 1, "id": "close-native", "operation": "closed", "error": None}, replies
    print("tool_dispatcher standalone native read worker: PASS")


if __name__ == "__main__":
    main()
