"""Real multicall contract test: unified window/target/action, no GUI input."""
import json
import subprocess
import sys


def run(exe, argv, request=None, status=0):
    result = subprocess.run([exe, *argv], input=request, capture_output=True,
                            text=True, encoding="utf-8", timeout=30)
    assert result.returncode == status, (argv, result.returncode, result.stderr, result.stdout)
    return [json.loads(line) for line in result.stdout.splitlines()]


def error(reply, *, source=None, type=None):
    assert set(reply) == {"value", "error"}, reply
    failure = reply["error"]
    assert failure and reply["value"] is None, reply
    assert set(failure) == {"source", "operation", "type", "message", "data", "causes"}, failure
    if source:
        assert failure["source"] == source, failure
    if type:
        assert failure["type"] == type, failure


def main():
    assert len(sys.argv) == 2
    exe = sys.argv[1]
    scan = {"operation": "scan_windows", "input": {"visible_only": True}}
    inactive = run(exe, ["--", "computer_use_v2", "--request-json", json.dumps(scan)], status=1)[0]
    error(inactive, source="computer_use_v2", type="session_inactive")
    registered = run(exe, ["--", "computer_use_v2", "register_session", "{}"])[0]
    assert registered["value"] == {"active": True}, registered
    windows = run(exe, ["--", "computer_use_v2", "--request-json", json.dumps(scan)])[0]
    assert isinstance(windows["value"], list)
    for item in windows["value"]:
        assert item["window"].isdigit(), item

    assert run(exe, ["--", "computer_use_v2", "--request-stdin"],
               json.dumps(scan) + "\n")[0]["error"] is None
    header = {"module": "computer_use_v2", "arguments": ["--request-stdin"]}
    assert run(exe, ["--stdin"], json.dumps(header) + "\n" + json.dumps(scan) + "\n")[0]["error"] is None
    assert run(exe, ["--", "computer_use_v2", "--stdin"],
               json.dumps({"arguments": ["--request-stdin"]}) + "\n" + json.dumps(scan) + "\n")[0]["error"] is None

    invalid_hwnd = "99999999999"
    reference = {
        "window": invalid_hwnd, "process_id": 4, "path": [0],
        "runtime_id": [1, -2], "automation_id": "", "name": "",
        "class_name": "Button", "control_type": 50000,
    }
    point = {"point": {"x": 10, "y": 12}}
    elem = {"element": reference}
    # Every action passes the 3-field ComputerUse boundary. Native HWND
    # validation aborts before any global mouse or keyboard injection.
    actions = [
        None, {"type": "left"}, {"type": "right"},
        {"type": "double_click"}, {"type": "scroll", "delta": -120},
        {"type": "text", "text": "xin chào"}, {"type": "press_key", "virtual_key": 13},
        {"type": "drag", "to": {"point": {"x": 15, "y": 24}}},
    ]
    for target in (point, elem):
        for action in actions:
            input_value = {"window": invalid_hwnd, "target": target, "action": action}
            reply = run(exe, ["--", "computer_use_v2", "computer_use",
                              json.dumps(input_value, ensure_ascii=False)], status=1)[0]
            error(reply, source="computer_use_v2")

    # Three positional executable arguments are also supported.
    reply = run(exe, ["--", "computer_use_v2", invalid_hwnd,
                      json.dumps(point), json.dumps({"type": "left"})], status=1)[0]
    error(reply, source="computer_use_v2")
    for operation in ("get_window", "screenshot_window"):
        reply = run(exe, ["--", "computer_use_v2", operation,
                          json.dumps({"window": invalid_hwnd})], status=1)[0]
        error(reply, source="computer_use_v2")
        if operation == "screenshot_window":
            assert reply["error"]["data"][0]["native_operation"] == "pin_window", reply
    error(run(exe, ["--", "computer_use_v2", "get_window",
                    json.dumps({"window": invalid_hwnd, "include_elements": True})], status=1)[0],
          source="computer_use_v2")

    jsonl = [scan, {"operation": "computer_use", "input": {
        "window": invalid_hwnd, "target": point, "action": {"type": "right"}}}, scan]
    replies = run(exe, ["--", "computer_use_v2", "--jsonl"],
                  "\n".join(json.dumps(item) for item in jsonl) + "\n", status=1)
    assert len(replies) == 3 and replies[0]["error"] is None and replies[1]["error"] and replies[2]["error"] is None

    malformed = [
        {"window": invalid_hwnd, "target": point},  # action must be present, even if null
        {"window": "0", "target": point, "action": {"type": "left"}},
        {"window": invalid_hwnd, "target": {"element": reference, "point": point["point"]}},
        {"window": invalid_hwnd, "target": {"element": {**reference, "path": "invalid"}}},
        {"window": invalid_hwnd, "target": point, "action": {"type": "invoke"}},
        {"window": invalid_hwnd, "target": point, "action": {"type": "move"}},
        {"window": invalid_hwnd, "target": point, "action": {"type": "scroll", "delta": 0}},
        {"window": invalid_hwnd, "target": point, "action": {"type": "press_key", "virtual_key": -1}},
        {"window": invalid_hwnd, "target": point, "action": {"type": "text"}},
        {"window": invalid_hwnd, "target": point, "action": {"type": "drag", "to": {}}},
    ]
    for item in malformed:
        error(run(exe, ["--", "computer_use_v2", "computer_use", json.dumps(item)], status=2)[0],
              source="computer_use_v2_cli", type="validation_error")

    # Direct native operations keep the public C++ API and expose
    # separate target- and action-specific inputs through the adapter.
    for operation, input_value in (
        ("computer_use_point", {"window": invalid_hwnd, "point": {"x": 2, "y": 3}, "action": None}),
        ("computer_use_element", {"window": invalid_hwnd, "element": reference, "action": None}),
        ("list_elements", {"window": invalid_hwnd}),
    ):
        error(run(exe, ["--", "computer_use_v2", operation,
                        json.dumps(input_value)], status=1)[0],
              source="computer_use_v2")

    for kind, payload in (("point", {"x": 3, "y": 4}), ("element", reference)):
        for verb, extra in (
            ("move", {}), ("left_click", {}), ("right_click", {}),
            ("double_click", {}), ("scroll", {"delta": 120}),
            ("type_text", {"text": "hello"}), ("press_key", {"virtual_key": 13}),
            ("drag", {"to": payload}),
        ):
            data = {"window": invalid_hwnd, kind: payload, **extra}
            reply = run(exe, ["--", "computer_use_v2", verb + "_" + kind,
                              json.dumps(data)], status=1)[0]
            error(reply, source="computer_use_v2")

    cancelled = run(exe, ["--", "computer_use_v2", "cancel_session", "{}"])[0]
    assert cancelled["value"] == {"active": False}, cancelled
    error(run(exe, ["--", "computer_use_v2", "scan_windows", "{}"], status=1)[0],
          source="computer_use_v2", type="session_inactive")

    # The old object-based action shape is rejected by every dedicated action tool.
    error(run(exe, ["--", "computer_use_v2", "left_click_element",
                    json.dumps({"window": invalid_hwnd, "element": reference,
                                "action": {"type": "left"}})], status=2)[0],
          source="computer_use_v2_cli", type="validation_error")

    # No obsolete action operations are callable.
    for obsolete in ("click_element", "click_point", "hover_element", "type_text",
                     "press_key", "drag_element", "scroll"):
        reply = run(exe, ["--", "computer_use_v2", obsolete, "{}"], status=2)[0]
        error(reply, source="computer_use_v2_cli", type="validation_error")

    print("computer_use_v2: separate tool adapters, all target/action kinds, argv/stdin/jsonl PASS")


if __name__ == "__main__":
    main()
