"""Local deterministic HTTP/SSE integration test for Session's new transport."""
import http.server
import json
import subprocess
import sys
import threading
import urllib.parse


def event(value):
    return ("data: " + json.dumps(value, separators=(",", ":")) + "\n\n").encode()


class Fixture(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path)
        responses = path.path == "/v1/responses"
        chat = path.path == "/v1/chat/completions"
        try:
            assert responses or chat, self.path
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert body["model"] == "mock-model" and body["stream"] is True
            items = body["input"] if responses else body["messages"]
            assert "messages" not in body if responses else "input" not in body
            assert body.get("reasoning", {}).get("effort") == "high" if responses else body.get("reasoning_effort") == "medium"
            summary = "compact_now_marker" in json.dumps(items)
            if summary:
                assert len(items) == 1 and "tools" not in body
                assert "PERSISTENT_CONTEXT_MARKER" not in json.dumps(body)
            else:
                assert body["tools"][0]["type"] == "function"
                if responses:
                    assert body["tools"][0]["name"] == "read_file"
                    assert "function" not in body["tools"][0]
                    assert body["instructions"] == "PERSISTENT_CONTEXT_MARKER"
                else:
                    assert body["tools"][0]["function"]["name"] == "read_file"
                    assert body["stream_options"]["include_usage"] is True
                    assert items[0]["role"] == "system"
                    assert items[0]["content"] == "PERSISTENT_CONTEXT_MARKER"
        except (AssertionError, KeyError, ValueError) as error:
            self.reply(400, ("invalid request: " + str(error)).encode())
            return

        if "failure" in path.query:
            self.reply(429, b'{"error":{"message":"rate limited"}}')
            return

        text = "short summary" if summary else "model output"
        payload = b""
        if responses:
            payload += event({"type": "response.output_text.delta", "delta": text})
            if "without_usage" not in path.query:
                payload += event({"type": "response.completed", "response": {
                    "usage": {"input_tokens": 10, "output_tokens": 2, "total_tokens": 12}
                }})
        else:
            payload += event({"choices": [{"delta": {"content": text}}]})
            if "without_usage" not in path.query:
                payload += event({"usage": {
                    "prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12
                }})
        payload += b"data: [DONE]\n\n"
        self.reply(200, payload)

    def reply(self, status, payload):
        self.send_response(status)
        self.send_header("Content-Type", "text/event-stream" if status == 200 else "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(payload)
        self.close_connection = True


def main():
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            return subprocess.run(
                [sys.argv[1], f"http://127.0.0.1:{server.server_port}"],
                check=False, timeout=50
            ).returncode
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    raise SystemExit(main())
