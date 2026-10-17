"""Validate the edit_file route and its original standalone HHError contract."""

import json
import pathlib
import subprocess
import sys
import tempfile


AGGREGATE = sys.argv[1]
STANDALONE_EDIT = sys.argv[2]
FIELDS = {"source", "operation", "type", "message", "data", "causes"}


def invoke(executable, *args, data=""):
    return subprocess.run([executable, *args], input=data, text=True,
                          encoding="utf-8", capture_output=True, check=False,
                          timeout=10)


def assert_hherror(error):
    assert set(error) == FIELDS, error
    assert all(isinstance(error[name], str) for name in
               ("source", "operation", "type", "message")), error
    assert isinstance(error["data"], list), error
    assert isinstance(error["causes"], list), error
    for cause in error["causes"]:
        assert_hherror(cause)


def edit(data, *args):
    return invoke(AGGREGATE, "--", "edit_file", *args, data=data)


wrong_args = invoke(AGGREGATE, "--", "edit_file", "--unexpected")
assert wrong_args.returncode != 0, wrong_args
bad = json.loads(wrong_args.stdout)
assert bad["ok"] is False
assert_hherror(bad["error"])
assert bad["error"]["data"][0]["code"] == "invalid_argument"

invalid = edit("{not-json", "--toolcall-stdin")
assert invalid.returncode == 2 and not invalid.stderr, invalid
packet = json.loads(invalid.stdout)
assert packet["ok"] is False
assert_hherror(packet["error"])
assert packet["error"]["type"] == "protocol_error"
assert packet["error"]["data"][0]["code"] == "invalid_json"

invalid_request = edit(json.dumps({"version": 1, "tool": "edit_file", "call_id": "c1",
                                  "arguments": {"requests": [{"path": "x"}]}}),
                       "--toolcall-stdin")
assert invalid_request.returncode == 2, invalid_request
packet = json.loads(invalid_request.stdout)
assert packet["call_id"] == "c1"
assert_hherror(packet["error"])
assert packet["error"]["data"][0]["code"] == "invalid_request"

with tempfile.TemporaryDirectory(prefix="hh-multicall-edit-") as temporary:
    root = pathlib.Path(temporary)
    aggregate_target = root / "aggregate.txt"
    standalone_target = root / "standalone.txt"
    for path in (aggregate_target, standalone_target):
        path.write_text("old text", encoding="utf-8")

    def payload(path, before="old text", after="new text"):
        return json.dumps({"version": 1, "tool": "edit_file", "call_id": "c2",
                           "arguments": {"requests": [{"path": str(path),
                                                       "old_content": before,
                                                       "new_content": after}]}},
                          ensure_ascii=False)

    combined = edit(payload(aggregate_target), "--toolcall-stdin")
    original = invoke(STANDALONE_EDIT, "--toolcall-stdin",
                      data=payload(standalone_target))
    assert combined.returncode == original.returncode == 0, (combined, original)
    assert aggregate_target.read_text(encoding="utf-8") == "new text"
    assert standalone_target.read_text(encoding="utf-8") == "new text"
    combined_packet = json.loads(combined.stdout)
    original_packet = json.loads(original.stdout)
    assert combined_packet["ok"] is original_packet["ok"] is True
    assert combined_packet["call_id"] == original_packet["call_id"] == "c2"
    assert combined_packet["results"][0]["error"] is None
    assert original_packet["results"][0]["error"] == 0

    rejected = edit(payload(aggregate_target, "not-present", "replacement"),
                    "--toolcall-stdin")
    assert rejected.returncode == 0, rejected
    result = json.loads(rejected.stdout)
    assert result["ok"] is False
    error = result["results"][0]["error"]
    assert_hherror(error)
    assert error["source"] == "edit_file"
    assert error["operation"] == "edit"
    assert result["results"][0]["ok"] is False
    assert aggregate_target.read_text(encoding="utf-8") == "new text"

print("MULTICALL_EDIT_FILE=PASS")
