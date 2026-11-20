"""LCD-sized RGB565 Live View via ESP32-S3 CH343 USB-UART.

Only this viewer opens COM6. The existing full-resolution Wi-Fi JPEG
capture is independent. Requires pyserial (requirements-preview.txt).
"""
from __future__ import annotations

import argparse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import struct
import sys
from threading import Event, Lock, Thread
import time
import webbrowser
import zlib
from urllib.parse import parse_qs, urlsplit

# Optional project-local dependency; do not alter the Electron toolchain.
sys.path.insert(0, str(Path(__file__).with_name(".preview-deps")))
try:
    import serial
except ImportError:
    serial = None


BAUD = 2_000_000
MAGIC = b"HHV1"
HEADER_SIZE = 20
SCREEN_WIDTH = 160
SCREEN_HEIGHT = 120
FRAME_BYTES = SCREEN_WIDTH * SCREEN_HEIGHT * 2


class FrameParser:
    """Recover complete and checksummed frames despite incidental UART logs."""

    def __init__(self):
        self.buffer = bytearray()

    def feed(self, chunk: bytes):
        self.buffer.extend(chunk)
        frames = []
        while True:
            start = self.buffer.find(MAGIC)
            if start < 0:
                # Preserve a partial magic at a read boundary.
                del self.buffer[: max(0, len(self.buffer) - len(MAGIC) + 1)]
                break
            if start:
                del self.buffer[:start]
            if len(self.buffer) < HEADER_SIZE:
                break
            length, width, height, seq, check = struct.unpack_from("<IHHII", self.buffer, 4)
            if length != FRAME_BYTES or width != SCREEN_WIDTH or height != SCREEN_HEIGHT:
                del self.buffer[:1]
                continue
            if len(self.buffer) < HEADER_SIZE + length:
                break
            pixels = bytes(self.buffer[HEADER_SIZE:HEADER_SIZE + length])
            if zlib.adler32(pixels) != check:
                del self.buffer[:1]
                continue
            del self.buffer[:HEADER_SIZE + length]
            frames.append((seq, width, height, pixels))
        return frames


class FrameHub:
    def __init__(self, port: str, baud: int):
        self.port = port
        self.baud = baud
        self.lock = Lock()
        self.seq = -1
        self.pixels = b""
        self.last_frame = 0.0
        self.last_browser = 0.0
        self.timestamps = deque(maxlen=30)
        self.error = ""
        self.serial_open = False
        self.stop = Event()

    def touch(self):
        with self.lock:
            self.last_browser = time.monotonic()

    def publish(self, seq: int, pixels: bytes):
        with self.lock:
            self.seq = seq
            self.pixels = pixels
            self.last_frame = time.monotonic()
            self.timestamps.append(self.last_frame)

    def snapshot(self):
        with self.lock:
            now = time.monotonic()
            active = now - self.last_frame < 4
            timestamps = list(self.timestamps)
            fps = (len(timestamps) - 1) / max(0.01, timestamps[-1] - timestamps[0]) \
                if len(timestamps) > 1 and active else 0
            return {
                "port": self.port,
                "serialOpen": self.serial_open,
                "seq": self.seq,
                "fresh": active,
                "fps": round(fps, 1),
                "resolution": f"{SCREEN_WIDTH}×{SCREEN_HEIGHT}",
                "error": self.error,
            }

    def read_forever(self):
        if serial is None:
            self.error = "Thiếu pyserial: python -m pip install -r requirements-preview.txt"
            return
        while not self.stop.is_set():
            try:
                port = serial.Serial()
                port.port = self.port
                port.baudrate = self.baud
                port.timeout = 0.15
                port.write_timeout = 2
                # Opening a CH343 port may reset the board via RTS/DTR.
                port.dtr = False
                port.rts = False
                port.open()
            except Exception as exc:
                self.error = f"Không mở được {self.port}: {exc}. Đóng Arduino Serial Monitor."
                self.stop.wait(1.5)
                continue

            self.error = ""
            parser = FrameParser()
            with port:
                self.serial_open = True
                enabled = False
                last_ping = 0.0
                try:
                    while not self.stop.is_set():
                        now = time.monotonic()
                        with self.lock:
                            viewer_active = now - self.last_browser < 2.5
                        if viewer_active != enabled:
                            port.write(b"HH_PREVIEW_ON\n" if viewer_active else b"HH_PREVIEW_OFF\n")
                            enabled = viewer_active
                            last_ping = now
                        elif enabled and now - last_ping > 1:
                            port.write(b"HH_PREVIEW_PING\n")
                            last_ping = now
                        data = port.read(8192)
                        if data:
                            for seq, _w, _h, pixels in parser.feed(data):
                                self.publish(seq, pixels)
                except Exception as exc:
                    self.error = f"Luồng COM bị ngắt: {exc}"
                finally:
                    try:
                        port.write(b"HH_PREVIEW_OFF\n")
                    except Exception:
                        pass
                    self.serial_open = False
            self.stop.wait(1.5)


HTML = """<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HH Camera · LCD Live View USB</title>
<style>
:root{color-scheme:dark;font-family:Inter,"Segoe UI",sans-serif;background:#121212;color:#eee}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}
main{display:grid;grid-template-columns:minmax(200px,260px) minmax(300px,370px);align-items:center;gap:44px}
h1{font-size:24px;letter-spacing:-.7px;margin:0 0 12px}p{line-height:1.6;color:#aaa}
.phone{width:220px;height:425px;border:9px solid #303034;border-radius:29px;background:#040609;
box-shadow:0 20px 80px #000a, inset 0 0 0 1px #717177;display:flex;flex-direction:column;
overflow:hidden;margin:auto}
.top{padding:12px 15px;display:flex;justify-content:space-between;font-size:9px;color:#a6bdc7}
.screen{flex:1;display:grid;place-items:center;padding:9px;background:#080b0d}
canvas{width:100%;height:auto;max-height:100%;object-fit:contain;image-rendering:pixelated;background:#10181d}
.bottom{padding:12px 15px 18px;font-size:10px;color:#a6bbc0;display:flex;justify-content:space-between}
.row{display:flex;gap:8px;align-items:center;padding:9px 0;border-bottom:1px solid #2e2e2e}
.dot{width:7px;height:7px;border-radius:50%;background:#6b6b6b;flex-shrink:0}
.dot.ok{background:#38cf91}.muted{color:#888;font-size:12px}
code{font:12px Consolas,monospace;background:#282828;border-radius:5px;padding:2px 6px}
button{border:1px solid #4e4e4e;background:#282828;color:#eee;border-radius:8px;padding:10px 14px;cursor:pointer}
button:hover{background:#383838}
.status{max-width:350px;overflow-wrap:anywhere;min-height:45px;font-size:12px}
@media(max-width:700px){main{grid-template-columns:1fr;gap:20px}section.info{order:-1}}
</style></head><body><main>
<div class="phone" id="lcd"><div class="top"><span>HH CAMERA</span><span>LIVE • USB</span></div>
<div class="screen"><canvas id="view" width="160" height="120" aria-label="Ảnh camera trực tiếp"></canvas></div>
<div class="bottom"><span>OV5640 · RGB565</span><span id="lcd-fps">— FPS</span></div></div>
<section class="info"><h1>Màn hình mô phỏng</h1>
<p>Xem hình trực tiếp qua cáp USB‑UART CH343. ESP32 tạo các pixel RGB565,
máy tính chỉ hiển thị đúng vùng ảnh đó. Không quay hoặc lưu video.</p>
<div class="row"><span class="dot" id="dot"></span><strong id="state">Đang mở cổng USB…</strong></div>
<div class="row"><span class="muted">Màn hình xem trước</span><span id="resolution">160×120</span></div>
<div class="row"><span class="muted">Tốc độ thực tế</span><strong id="fps">—</strong></div>
<p id="detail" class="status muted">Đang chờ khung hình từ ESP32.</p>
<button id="fullscreen" type="button">Phóng to màn hình</button>
<p class="muted">Chụp ảnh chất lượng cao vẫn dùng nút <b>Chụp ảnh</b> ở
Camera trong Harness qua Wi‑Fi. Luồng USB này chỉ dùng để xem trực tiếp.
Đóng tab để ngừng yêu cầu xem trước.</p></section></main>
<script>
const cvs=document.getElementById("view"),ctx=cvs.getContext("2d",{alpha:false});
const image=ctx.createImageData(160,120),px=image.data;
let sequence=-1,lastFrame=0,active=true;
document.getElementById("fullscreen").onclick=()=>document.getElementById("lcd").requestFullscreen();
document.addEventListener("visibilitychange",()=>{active=!document.hidden;});
async function poll(){
try{
  if(active){
    const [s,r]=await Promise.all([
      fetch("/status",{cache:"no-store"}).then(r=>r.json()),
      fetch("/frame?after="+sequence,{cache:"no-store"})
    ]);
    const alive=s.serialOpen;
    document.getElementById("dot").classList.toggle("ok",alive&&s.fresh);
    document.getElementById("state").textContent=alive?
      (s.fresh?"Live View đang chạy":"Đã kết nối USB · chờ khung hình"):"Chưa mở được cổng USB";
    document.getElementById("fps").textContent=s.fps+" FPS";
    document.getElementById("lcd-fps").textContent=s.fps+" FPS";
    document.getElementById("detail").textContent=s.error||(
      s.fresh?"Khung hình #"+s.seq+" · cáp USB, không dùng Wi‑Fi để xem trực tiếp":
      "Đang đợi khung hình. Nếu Serial Monitor đang mở, hãy đóng lại.");
    if(r.status===200){
      const seq=Number(r.headers.get("x-frame-sequence"));
      const rgb=new Uint8Array(await r.arrayBuffer());
      if(rgb.length===160*120*2){
        for(let i=0;i<160*120;i++){
          const v=rgb[i*2]|(rgb[i*2+1]<<8),j=i*4;
          px[j]=((v>>11)&31)*255/31;
          px[j+1]=((v>>5)&63)*255/63;
          px[j+2]=(v&31)*255/31;px[j+3]=255;
        }
        ctx.putImageData(image,0,0);sequence=seq;lastFrame=Date.now();
      }
    }
  }
}catch(err){document.getElementById("detail").textContent=String(err)}
setTimeout(poll,140);
}
poll();
</script></body></html>"""


def handler_for(hub: FrameHub):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            parsed = urlsplit(self.path)
            if parsed.path not in ("/", "/status", "/frame"):
                self.send_error(404)
                return
            hub.touch()
            if parsed.path == "/":
                payload = HTML.encode("utf-8")
                content_type = "text/html; charset=utf-8"
            elif parsed.path == "/status":
                payload = json.dumps(hub.snapshot(), ensure_ascii=False).encode("utf-8")
                content_type = "application/json; charset=utf-8"
            else:
                after = parse_qs(parsed.query).get("after", ["-1"])[0]
                with hub.lock:
                    seq, payload = hub.seq, hub.pixels
                if str(seq) == after or not payload:
                    self.send_response(204)
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    return
                content_type = "application/octet-stream"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if parsed.path == "/frame":
                self.send_header("X-Frame-Sequence", str(seq))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format, *args):
            pass

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", default="COM6", help="CH343 serial COM port")
    parser.add_argument("--baud", type=int, default=BAUD)
    parser.add_argument("--http-port", type=int, default=18767)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    hub = FrameHub(args.port, args.baud)
    thread = Thread(target=hub.read_forever, daemon=True, name="camera-usb-reader")
    thread.start()
    address = f"http://127.0.0.1:{args.http_port}/"
    server = ThreadingHTTPServer(("127.0.0.1", args.http_port), handler_for(hub))
    print("HH Live View LCD (USB):", address, "·", args.port, "@", args.baud, flush=True)
    if not args.no_browser:
        webbrowser.open(address)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        hub.stop.set()
        server.server_close()
        thread.join(timeout=3)


if __name__ == "__main__":
    main()
