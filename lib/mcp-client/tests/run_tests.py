"""HTTP fixture for the standalone MCP C++ client; no external network."""
import http.server
import json
import subprocess
import sys
import threading
import tempfile
import queue
from pathlib import Path


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/legacy/cross-origin":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"event: endpoint\ndata: https://unexpected.example/messages\n\n")
            self.wfile.flush()
            return
        streamable = self.path == "/mcp" and self.headers.get("MCP-Protocol-Version") == "2025-11-25"
        if not streamable and self.path != "/legacy/sse":
            self.send_error(404)
            return
        if streamable and self.headers.get("Mcp-Session-Id") != "server-123":
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            if streamable:
                self.wfile.write(b": streamable subscription ready\n\n")
            else:
                self.wfile.write(b"event: endpoint\ndata: /legacy/messages\n\n")
            self.wfile.flush()
            while True:
                try:
                    packet = (self.server.http_events if streamable
                              else self.server.legacy_events).get(timeout=0.2)
                except queue.Empty:
                    continue
                self.wfile.write(b": keepalive\n\n")
                self.wfile.write(("event: message\ndata: " + json.dumps(packet) + "\n\n").encode())
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def do_POST(self):
        count = int(self.headers["Content-Length"])
        request = json.loads(self.rfile.read(count))
        method = request.get("method", "")
        if method == "notifications/push":
            self.server.http_events.put({"jsonrpc": "2.0",
                "method": "notifications/tools/list_changed",
                "params": {"stream": "2025-GET"}})
            self.send_response(202)
            self.end_headers()
            return
        if self.path == "/legacy/messages":
            if method == "initialize":
                result = {"protocolVersion": "2024-11-05",
                          "capabilities": {"tools": {}},
                          "serverInfo": {"name": "legacy-fixture", "version": "1"}}
                self.server.legacy_events.put({"jsonrpc": "2.0", "id": request["id"], "result": result})
            elif "id" in request:
                self.server.legacy_events.put({"jsonrpc": "2.0", "method": "notifications/message",
                                               "params": {"from": "sse-subscription"}})
                self.server.legacy_events.put({"jsonrpc": "2.0", "id": request["id"],
                                               "result": {"tools": []}})
            self.send_response(202)
            self.end_headers()
            return
        if method == "bad/auth":
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"code": "invalid_token",
                                              "message": "Missing or invalid authorization"}}).encode())
            return
        if request.get("jsonrpc") != "2.0":
            self.send_response(400)
            self.end_headers()
            return
        if method == "tools/call":
            if self.headers.get("MCP-Protocol-Version") != "2026-07-28":
                self.send_response(400)
                self.end_headers()
                return
            if self.headers.get("Mcp-Method") != method or self.headers.get("Mcp-Name") != request.get("params", {}).get("name"):
                self.send_response(400)
                self.end_headers()
                return
            name = request.get("params", {}).get("name", "")
            if name.startswith("mrtr_"):
                params = request["params"]
                state = params.get("requestState")
                response = {"jsonrpc": "2.0", "id": request["id"]}
                if name == "mrtr_invalid":
                    response["result"] = {"resultType": "input_required", "inputRequests": {
                        "unexpected": {"method": "evil/operation", "params": {}}}}
                elif name == "mrtr_loop":
                    response["result"] = {"resultType": "input_required", "requestState": "still-waiting"}
                elif name == "mrtr_error":
                    response["error"] = {"code": -32602, "message": "Refused"}
                elif state is None:
                    response["result"] = {"resultType": "input_required",
                        "requestState": "opaque-round-1",
                        "inputRequests": {"confirm": {"method": "elicitation/create",
                            "params": {"message": "Continue?", "requestedSchema": {
                                "type": "object", "properties": {"ok": {"type": "boolean"}}}}}}}
                elif state == "opaque-round-1" and params.get("inputResponses", {}).get("confirm", {}).get("content", {}).get("ok") is True:
                    response["result"] = {"resultType": "input_required", "requestState": "opaque-round-2"}
                elif state == "opaque-round-2" and "inputResponses" not in params:
                    response["result"] = {"resultType": "complete",
                        "content": [{"type": "text", "text": "MRTR complete"}]}
                else:
                    response["error"] = {"code": -32602, "message": "Invalid MRTR retry"}
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(response).encode())
                return
        if method == "server/discover":
            metadata = request.get("params", {}).get("_meta", {})
            if (self.headers.get("MCP-Protocol-Version") != "2026-07-28"
                    or self.headers.get("Mcp-Method") != "server/discover"
                    or metadata.get("io.modelcontextprotocol/protocolVersion") != "2026-07-28"
                    or metadata.get("io.modelcontextprotocol/clientInfo", {}).get("name")
                        not in ("homegrowh-test", "homegrowh-mcp-config-smoke")
                    or not isinstance(metadata.get("io.modelcontextprotocol/clientCapabilities"), dict)):
                self.send_response(400)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "jsonrpc": "2.0",
                "id": request["id"],
                "result": {
                    "resultType": "complete",
                    "supportedVersions": ["2026-07-28"],
                    "capabilities": {"tools": {}},
                    "_meta": {
                        "io.modelcontextprotocol/serverInfo": {
                            "name": "http-fixture", "version": "1.0"
                        }
                    }
                }
            }).encode())
            return
        if (method == "tools/list"
                and self.headers.get("MCP-Protocol-Version") == "2025-11-25"
                and self.headers.get("Mcp-Session-Id") != "server-123"):
            self.send_response(400)
            self.end_headers()
            return
        if "id" not in request:
            self.send_response(202)
            self.end_headers()
            return
        self.send_response(200)
        if method == "initialize":
            self.send_header("Mcp-Session-Id", "server-123")
        if method == "tools/list":
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.end_headers()
            events = [
                {"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progress": 1}},
                {"jsonrpc": "2.0", "id": request["id"], "result": {"tools": []}},
            ]
            for event in events:
                self.wfile.write(f"event: message\ndata: {json.dumps(event)}\n\n".encode())
        else:
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.end_headers()
            result_id = "wrong" if method == "bad/id" else request["id"]
            result = {"ok": True}
            if method == "initialize":
                result = {"protocolVersion": "2025-11-25",
                          "capabilities": {"tools": {}},
                          "serverInfo": {"name": "http-fixture", "version": "1.0"}}
            self.wfile.write(json.dumps({"jsonrpc": "2.0", "id": result_id,
                                          "result": result}).encode())

    def log_message(self, *args):
        pass


def main():
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.legacy_events = queue.Queue()
        server.http_events = queue.Queue()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{server.server_port}/mcp"
        with tempfile.TemporaryDirectory(prefix="hh-mcp-") as directory:
            config = Path(directory) / "mcp.toml"
            invalid = Path(directory) / "invalid.toml"
            config.write_text(
                f'[mcpServers.local]\n'
                f'type = "stdio"\n'
                f'command = {json.dumps(sys.argv[2].replace(chr(92), "/"))}\n'
                f'args = ["argument with spaces"]\n'
                f'protocol_version = "2025-11-25"\n'
                f'timeout_ms = 3000\n'
                f'[mcpServers.local.env]\n'
                f'MCP_SMOKE = "loaded-from-toml"\n'
                f'[mcpServers.remote]\n'
                f'type = "http"\n'
                f'url = {json.dumps(url)}\n'
                f'[mcpServers.modern]\n'
                f'type = "http"\n'
                f'url = {json.dumps(url)}\n'
                f'protocol_version = "2026-07-28"\n', encoding="utf-8")
            invalid.write_text('[mcpServers.bad\ncommand = "bad"\n', encoding="utf-8")
            result = subprocess.run(
                [sys.argv[1], sys.argv[2], url, sys.argv[3], str(config), str(invalid)],
                timeout=25)
            if result.returncode == 0 and len(sys.argv) > 4:
                result = subprocess.run(
                    [sys.argv[4], str(config), "modern"],
                    timeout=25)
        server.shutdown()
        return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
