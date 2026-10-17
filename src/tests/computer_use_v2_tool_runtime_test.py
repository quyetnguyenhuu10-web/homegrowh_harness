"""Real Tool Runtime routing of twenty separate GUI tools, no GUI injection."""
import json
from pathlib import Path
import subprocess
import sys


def invoke(exe, argv, data):
    result = subprocess.run([str(exe), *argv], input=json.dumps(data),
                            capture_output=True, encoding="utf-8", timeout=30)
    assert result.returncode == 0, (result.returncode, result.stderr, result.stdout)
    return json.loads(result.stdout)


def sources(error):
    return [error["source"], *(item for cause in error.get("causes", []) for item in sources(cause))]


def main():
    root = Path(__file__).resolve().parents[2]
    exe = (Path(sys.argv[1]) if len(sys.argv) > 1 else root / "executable/homegrowth_harness.exe").resolve()
    definitions = json.loads((root / "package/tools/src/tool_groups/computer_use.json").read_text(encoding="utf-8"))
    reference = {"window": "99999999999", "process_id": 1, "path": [],
                 "runtime_id": [], "automation_id": "", "name": "",
                 "class_name": "", "control_type": 50000}
    targets = {"Point": {"point": {"x": 10, "y": 12}},
               "Element": {"element": reference}}
    actions = {
        "Move": {}, "LeftClick": {}, "RightClick": {}, "DoubleClick": {},
        "Scroll": {"delta": -120}, "TypeText": {"text": "hello"},
        "PressKey": {"virtual_key": 13},
    }
    cases = {}
    for kind, target in targets.items():
        for verb, fields in actions.items():
            cases["Computer" + verb + kind] = {"window": "99999999999", **target, **fields}
        cases["ComputerDrag" + kind] = {
            "window": "99999999999", **target, "to": target[kind.lower()]}
    cases.update({
        "ComputerRegisterSession": {},
        "ComputerCancelSession": {},
        "ComputerScreenshotWindow": {"window": "99999999999"},
        "ComputerGetWindow": {"window": "99999999999"},
        "ComputerScanWindows": {},
        "ComputerListElements": {"window": "99999999999"},
    })
    assert set(entry["function"]["name"] for entry in definitions) == set(cases)
    for definition in definitions[:16]:
        params = definition["function"]["parameters"]
        assert "target" not in params["properties"] and "action" not in params["properties"]
        assert all(field in params["properties"] for field in params["required"])
    for entry in definitions:
        schema = entry["function"]["parameters"]
        assert schema["type"] == "object" and schema["additionalProperties"] is False

    for name, inputs in cases.items():
        tool_call = {"id": "probe-" + name, "type": "function", "function": {
            "name": name, "arguments": json.dumps(inputs)}}
        packet = invoke(exe, ["--", "tool_runtime"], {
            "settings_path": str(root / "configs/runtimev2.toml"),
            "tool_definitions": definitions,
            "tool_call": tool_call,
        })
        assert packet["result"]["tool_call_id"] == tool_call["id"], packet
        payload = json.loads(packet["result"]["content"])
        assert len(payload["results"]) == 1, payload
        outcome = payload["results"][0]
        if name in ("ComputerRegisterSession", "ComputerCancelSession"):
            assert outcome["ok"] is True and isinstance(outcome["value"], dict), payload
        else:
            assert outcome["ok"] is False and outcome["value"] is None, payload
            err = outcome["error"]
            assert "computer_use_v2" in sources(err), payload
            def types(item):
                return [item["type"], *(value for cause in item.get("causes", [])
                                        for value in types(cause))]
            assert "session_inactive" in types(err), payload
            assert set(err) == {"source", "operation", "type", "message", "data", "causes"}

    # Move is action-free and reaches native HWND checking.
    move_inputs = {"window": "99999999999", "point": {"x": 10, "y": 12}}
    move_call = {"id": "move-only", "type": "function", "function": {
        "name": "ComputerMovePoint", "arguments": json.dumps(move_inputs)}}
    reply = invoke(exe, ["--", "tool_runtime"], {
        "settings_path": str(root / "configs/runtimev2.toml"),
        "tool_definitions": definitions, "tool_call": move_call,
    })
    move_error = json.loads(reply["result"]["content"])["results"][0]["error"]
    assert "computer_use_v2" in sources(move_error), move_error

    # Each operation's unique parameter is mandatory when needed.
    omitted_call = {"id": "omitted-delta", "type": "function", "function": {
        "name": "ComputerScrollPoint", "arguments": json.dumps(move_inputs)}}
    rejected = invoke(exe, ["--", "tool_runtime"], {
        "settings_path": str(root / "configs/runtimev2.toml"),
        "tool_definitions": definitions, "tool_call": omitted_call,
    })
    omitted_error = json.loads(rejected["result"]["content"])["results"][0]["error"]
    assert omitted_error["source"] == "tool_runtime" and omitted_error["type"] == "validation_error", omitted_error

    # In native batches a valid tool name must correlate both individual
    # results and report their true errors without crashing the subprocess.
    batch = invoke(exe, ["--", "computer_use_v2", "--toolcall-stdin"], {
        "version": 1, "tool": "ComputerMovePoint", "call_id": "batch",
        "arguments": {"requests": [
            {"window": "99999999999", "point": {"x": 0, "y": 0}},
            {"window": "0", "point": {"x": 0, "y": 0}}]},
    })
    assert batch["call_id"] == "batch" and len(batch["results"]) == 2, batch
    assert all(not item["ok"] for item in batch["results"]), batch
    # A model-supplied action object and wrong target kinds cannot reach native.
    for name, invalid in (
        ("ComputerMovePoint", {"window": "99999999999", "point": {"x": 1, "y": 2},
                               "action": {"type": "left"}}),
        ("ComputerMovePoint", {"window": "99999999999", "element": reference}),
        ("ComputerMoveElement", {"window": "99999999999", "point": {"x": 1, "y": 2}}),
        ("ComputerTypeTextElement", {"window": "99999999999", "element": reference,
                                     "text": "test", "delta": 120}),
    ):
        tool = {"id": "wrong-target", "type": "function",
                "function": {"name": name, "arguments": json.dumps(invalid)}}
        packet = invoke(exe, ["--", "tool_runtime"], {
            "settings_path": str(root / "configs/runtimev2.toml"),
            "tool_definitions": definitions, "tool_call": tool,
        })
        failure = json.loads(packet["result"]["content"])["results"][0]["error"]
        assert failure["source"] == "tool_runtime" and failure["type"] == "validation_error", failure

    print("Computer Use V2: twenty action/read tools plus register/cancel via Tool Runtime PASS")


if __name__ == "__main__":
    main()
