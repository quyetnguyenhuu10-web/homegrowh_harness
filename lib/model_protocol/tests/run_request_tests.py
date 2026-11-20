"""Local HTTP/SSE fixture for the protocol-independent endpoint client."""

import http.server
import json
import subprocess
import sys
import threading


class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/idle":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(b"data: idle\n\n")
            self.wfile.flush()
            # No subsequent provider traffic may be needed to observe Cancel.
            self.connection.settimeout(3)
            try:
                self.rfile.read(1)
            except (TimeoutError, ConnectionError):
                pass
            self.close_connection = True
            return
        if self.path == "/http":
            status, payload = 429, b'{"error":"rate limited"}'
        elif self.path == "/raw":
            status, payload = 200, b"data: not-json\n\n"
        else:
            status = 200
            payload = (
                b"data: "
                + json.dumps({"echo": body, "headers": {k.lower(): v for k, v in self.headers.items()}}, separators=(",", ":")).encode()
                + b"\n\ndata: [DONE]\n\n"
            )
        self.send_response(status)
        self.send_header("Content-Type", "text/event-stream")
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
            result = subprocess.run(
                [sys.argv[1], f"http://127.0.0.1:{server.server_port}"],
                timeout=25, check=False,
            )
        finally:
            server.shutdown()
            thread.join()
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
