"""Exercise Session-owned V2 history/compaction against a local HTTP fixture."""
import sys
import contextlib
import json
import subprocess
import threading
import http.server

sys.dont_write_bytecode = True


def event(payload):
    return ("data: " + json.dumps(payload, separators=(",", ":")) + "\n\n").encode()


class Fixture(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_POST(self):
        # Keep the old HTTP-error and usage test cases self-contained here.
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        path = self.path
        if path in {"/http", "/partial"}:
            status, payload = 429, b'{"error":{"code":"rate_limit","message":"slow down"}}'
        elif path == "/invalid_json":
            status, payload = 200, b"data: {invalid\n\n"
        elif path == "/invalid_usage":
            status, payload = 200, event({"usage": {
                "completion_tokens": 2, "prompt_tokens": 3, "total_tokens": "bad"}})
        else:
            status, payload = 200, b""
            if path != "/empty":
                payload += event({"choices": [{"delta": {"content": "summary text"}}]})
            if path != "/without_usage":
                payload += event({"usage": {
                    "completion_tokens": 2, "prompt_tokens": 3, "total_tokens": 5}})
            payload += b"data: [DONE]\n\n"
            if request.get("stream_options", {}).get("include_usage") is not True:
                self.send_error(400, "Expected schema-configured include_usage")
                return
        self.send_response(status)
        self.send_header("Content-Type", "text/event-stream" if status == 200 else "application/json")
        self.send_header("Content-Length", str(len(payload) + (17 if path == "/partial" else 0)))
        self.send_header("Connection", "close")
        self.end_headers()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(payload)
        self.close_connection = True


class SessionFixture(Fixture):
    """Assert the new request/compaction envelope at the actual HTTP boundary."""

    def do_POST(self):
        if self.path not in {"/responses", "/chat/completions", "/bonsai"}:
            return super().do_POST()
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        responses = self.path == "/responses"
        bonsai = self.path == "/bonsai"
        try:
            assert request["stream"] is True and request["model"] == "fixture-model"
            if responses:
                assert "messages" not in request and "stream_options" not in request
                assert request["reasoning"] == {"effort": "high"}
                assert isinstance(request["input"], list) and request["input"]
                data = request["input"]
            else:
                if bonsai:
                    assert "stream_options" not in request
                else:
                    assert request["stream_options"] == {"include_usage": True}
                assert isinstance(request["messages"], list) and request["messages"]
                data = request["messages"]
            summary = any("condense-fixture" in str(row) for row in data)
            if not summary:
                assert request.get("instructions") == "PERSISTENT_CONTEXT_MARKER" if responses else (
                    data[0] == {"role": "system", "content": "PERSISTENT_CONTEXT_MARKER"})
                assert "tools" in request and len(request["tools"]) == 1
                tool = request["tools"][0]
                if responses:
                    assert tool["type"] == "function" and tool["name"] == "echo"
                    assert "function" not in tool
                else:
                    assert tool["function"]["name"] == "echo"
        except (AssertionError, KeyError, TypeError) as error:
            self.send_error(422, "Wrong request envelope: " + str(error))
            return

        content = "condensed-summary" if summary else "final answer"
        if responses:
            payload = (
                event({"type": "response.output_text.delta", "delta": content})
                + event({"type": "response.completed", "response": {
                    "usage": {"input_tokens": 11, "output_tokens": 3, "total_tokens": 14}}})
                + b"data: [DONE]\n\n"
            )
        elif bonsai:
            payload = (
                event({"choices": [{"delta": {"content": content}}]})
                + event({"timings": {"cache_n": 2, "prompt_n": 9, "predicted_n": 3}})
                + b"data: [DONE]\n\n"
            )
        else:
            payload = (
                event({"choices": [{"delta": {"content": content}}]})
                + event({"usage": {
                    "prompt_tokens": 11, "completion_tokens": 3, "total_tokens": 14}})
                + b"data: [DONE]\n\n"
            )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(payload)
        self.close_connection = True


def main():
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), SessionFixture) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            result = subprocess.run(
                [sys.argv[1], f"http://127.0.0.1:{server.server_port}"],
                timeout=45, check=False,
            )
        finally:
            server.shutdown()
            worker.join()
    return result.returncode


if __name__ == "__main__":
    sys.exit(main())
