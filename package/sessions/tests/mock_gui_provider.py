"""Deterministic OpenAI-compatible SSE fixture driving real Session/Terminal calls.

Usage: python mock_gui_provider.py <native-runner.exe> <workspace> <runtime.toml> <definitions.json>
It only replaces model output. All tools run through Session and the sandbox.
"""

import http.server
import json
import re
import subprocess
import sys
import threading
from pathlib import Path


GUI_NAME = "HH Mock Provider GUI Smoke"
GUI_FILE = "hh_mock_provider_gui.ps1"
GUI_SCRIPT = """\
Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
Add-Type -AssemblyName System.Drawing -ErrorAction Stop
$form = New-Object System.Windows.Forms.Form
$form.Text = 'HH Mock Provider GUI Smoke'
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object System.Drawing.Size(470,220)
$form.TopMost = $true
$label = New-Object System.Windows.Forms.Label
$label.Text = 'GUI launched successfully'
$label.AutoSize = $true
$label.Location = New-Object System.Drawing.Point(24,30)
$form.Controls.Add($label)
$button = New-Object System.Windows.Forms.Button
$button.Text = 'Click me'
$button.Size = New-Object System.Drawing.Size(120,40)
$button.Location = New-Object System.Drawing.Point(24,85)
$button.Add_Click({ $label.Text = 'Clicked!' })
$form.Controls.Add($button)
[void]$form.ShowDialog()
"""


def tool_result(message):
    if message.get("role") != "tool":
        raise ValueError("Expected tool result in model history")
    payload = json.loads(message["content"])
    result = payload["results"][0]
    return result


class MockProvider(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    workspace = None
    observed = []
    errors = []

    def log_message(self, *_args):
        pass

    def reply(self, payload, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(payload)
        self.close_connection = True

    def do_POST(self):
        try:
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert self.path == "/v1/chat/completions"
            assert request["stream_options"]["include_usage"] is True
            assert request["model"] == "hh-gui-mock"
            messages = request["messages"]
            tools = [message for message in messages if message.get("role") == "tool"]
            step = len(tools)
            result = tool_result(tools[-1]) if tools else None
            self.observed.append({"request": step, "last_result": result})
            if result is not None and not result.get("ok", False):
                raise RuntimeError(f"Tool at step {step} failed: {json.dumps(result)}")

            terminal_id = None
            for previous in reversed(tools):
                value = tool_result(previous).get("value")
                if isinstance(value, dict) and isinstance(value.get("terminalId"), str):
                    terminal_id = value["terminalId"]
                    break

            script_path = (self.workspace / GUI_FILE).as_posix()
            if step == 0:
                name, arguments = "write", {"filePath": str(self.workspace / GUI_FILE), "content": GUI_SCRIPT}
            elif step == 1:
                command = (
                    "try { $mockGui = Start-Process -FilePath 'pwsh.exe' "
                    f"-ArgumentList @('-NoLogo','-NoProfile','-File','{script_path}') "
                    "-PassThru -ErrorAction Stop; "
                    "Write-Output ('MOCK_GUI_PID=' + $mockGui.Id) "
                    "} catch { Write-Output ('MOCK_GUI_ERROR=' + $_.Exception.Message) }"
                )
                name, arguments = "TerminalRun", {
                    "shell": "pwsh", "workdir": str(self.workspace), "command": command}
            elif step == 2:
                name, arguments = "TerminalStatus", {"terminalId": terminal_id}
            elif 3 <= step <= 14:
                past_output = ""
                next_cursor = 0
                for previous in tools[3:]:
                    value = tool_result(previous).get("value")
                    if isinstance(value, dict) and isinstance(value.get("output"), str):
                        past_output += value["output"]
                        next_cursor = value.get("cursor", next_cursor)
                match = re.search(r"MOCK_GUI_PID=(\d+)", past_output)
                if "MOCK_GUI_ERROR=" in past_output:
                    raise RuntimeError("Start-Process error: " + past_output[-2000:])
                if match:
                    payload = {
                        "choices": [{"index": 0, "delta": {
                            "content": f"MOCK_GUI_LAUNCHED_PID={match.group(1)}"}, "finish_reason": "stop"}]}
                    self.observed[-1]["reported_pid"] = int(match.group(1))
                    self.send_events([payload])
                    return
                if step == 14:
                    raise RuntimeError("Terminal.read never produced a GUI PID")
                name, arguments = "TerminalRead", {
                    "terminalId": terminal_id, "cursor": next_cursor, "limit": 8192}
            else:
                raise RuntimeError(f"Unexpected tool step {step}")

            self.observed[-1]["issued"] = {"name": name, "arguments": arguments}
            event = {"choices": [{"index": 0, "delta": {"tool_calls": [{
                "index": 0, "id": f"mock_gui_call_{step:02d}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments, separators=(",", ":"))}
            }]}, "finish_reason": "tool_calls"}]}
            self.send_events([event])
        except Exception as error:
            self.errors.append(str(error))
            self.reply(json.dumps({"error": {"message": str(error)}}).encode(), status=500)

    def send_events(self, events):
        events.append({"choices": [], "usage": {
            "prompt_tokens": 150, "completion_tokens": 30, "total_tokens": 180}})
        payload = b"".join(
            ("data: " + json.dumps(event, separators=(",", ":")) + "\n\n").encode()
            for event in events) + b"data: [DONE]\n\n"
        self.reply(payload)


def main():
    if len(sys.argv) != 5:
        raise SystemExit("Usage: mock_gui_provider.py <runner.exe> <workspace> <runtime.toml> <definitions.json>")
    runner, workspace, settings, definitions = sys.argv[1:]
    MockProvider.workspace = Path(workspace).resolve()
    if not MockProvider.workspace.is_dir():
        raise SystemExit("Workspace not found")
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockProvider) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            endpoint = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
            print("MOCK_ENDPOINT=" + endpoint, flush=True)
            result = subprocess.run(
                [runner, workspace, settings, definitions, endpoint],
                capture_output=True, text=True, timeout=160)
            print("NATIVE_EXIT=" + str(result.returncode), flush=True)
            print(result.stdout, flush=True)
            print(result.stderr, file=sys.stderr, flush=True)
            print("MOCK_REQUESTS=" + str(len(MockProvider.observed)), flush=True)
            for entry in MockProvider.observed:
                issued = entry.get("issued", {})
                print("MOCK_STEP=" + json.dumps({
                    "step": entry["request"], "tool": issued.get("name"),
                    "action": issued.get("arguments", {}).get("action"),
                    "ok": entry["last_result"].get("ok") if entry["last_result"] else None,
                    "pid": entry.get("reported_pid")
                }), flush=True)
            if MockProvider.errors:
                print("MOCK_ERRORS=" + json.dumps(MockProvider.errors), flush=True)
            return 0 if result.returncode == 0 and not MockProvider.errors else 1
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    sys.exit(main())
