"""Verify opaque binary payloads and executable framing end-to-end."""
import os
import pathlib
import queue
import struct
import subprocess
import sys
import threading
import uuid

KIND = {"command": 1, "result": 2, "data": 3, "receipt": 4, "ready": 5}
OP = {"none": 0, "register": 1, "send": 2, "unregister": 3, "ack": 4, "receive": 5, "close": 6}


def text_field(value):
    raw = value.encode("utf-8")
    return struct.pack("<I", len(raw)) + raw


def byte_field(value):
    return struct.pack("<I", len(value)) + value


def encode(kind="command", operation="none", request_id=0, address="",
           handle="", reply_address="", message_id="", status="",
           payload=b"", timeout_ms=-1, workers=0, ok=True):
    body = struct.pack("<BBBBQ", 1, KIND[kind], OP[operation], int(ok), request_id)
    body += b"".join(text_field(s) for s in
                     (address, handle, reply_address, message_id, status))
    body += struct.pack("<qI", timeout_ms, workers)
    body += byte_field(payload) + b"\x00"
    return byte_field(body)


class Decode:
    def __init__(self, data):
        self.data = memoryview(data)
        self.cursor = 0

    def take(self, fmt):
        n = struct.calcsize(fmt)
        if self.cursor + n > len(self.data):
            raise ValueError("Truncated binary structure")
        value = struct.unpack_from(fmt, self.data, self.cursor)
        self.cursor += n
        return value[0] if len(value) == 1 else value

    def blob(self):
        size = self.take("<I")
        if self.cursor + size > len(self.data):
            raise ValueError("Truncated binary field")
        value = self.data[self.cursor:self.cursor + size].tobytes()
        self.cursor += size
        return value

    def string(self):
        return self.blob().decode("utf-8")

    def value(self):
        tag = self.take("<B")
        if tag == 0:
            return None
        if tag == 1:
            return self.string()
        if tag == 2:
            return self.take("<q")
        if tag == 3:
            return bool(self.take("<B"))
        if tag == 4:
            return self.take("<d")
        if tag == 5:
            return self.blob()
        if tag == 6:
            return [self.value() for _ in range(self.take("<I"))]
        if tag == 7:
            return {self.string(): self.value() for _ in range(self.take("<I"))}
        raise ValueError("Unknown error data tag")

    def error(self):
        keys = ("source", "operation", "type", "message")
        result = {key: self.string() for key in keys}
        result["data"] = [self.value() for _ in range(self.take("<I"))]
        result["causes"] = [self.error() for _ in range(self.take("<I"))]
        return result


def decode(data):
    reader = Decode(data)
    version, kind, operation, ok, request_id = reader.take("<BBBBQ")
    assert version == 1
    result = dict(kind=kind, operation=operation, ok=bool(ok), request_id=request_id)
    for field in ("address", "handle", "reply_address", "message_id", "status"):
        result[field] = reader.string()
    result["timeout_ms"] = reader.take("<q")
    result["workers"] = reader.take("<I")
    result["payload"] = reader.blob()
    result["error"] = reader.error() if reader.take("<B") == 1 else None
    assert reader.cursor == len(reader.data), result
    return result


def read_exact(pipe, size):
    data = b""
    while len(data) < size:
        chunk = pipe.read(size - len(data))
        if not chunk:
            raise EOFError("Executable closed binary stream")
        data += chunk
    return data


class Process:
    def __init__(self, command):
        self.child = subprocess.Popen(command, stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.responses = queue.Queue()
        self.unmatched = {}
        self.reader = threading.Thread(target=self._pump, daemon=True)
        self.reader.start()

    def _pump(self):
        try:
            while True:
                size = struct.unpack("<I", read_exact(self.child.stdout, 4))[0]
                assert 0 < size <= 16 * 1024 * 1024
                self.responses.put(decode(read_exact(self.child.stdout, size)))
        except EOFError:
            return
        except Exception as e:
            self.responses.put({"decode_failure": str(e)})

    def next(self):
        result = self.responses.get(timeout=8)
        assert "decode_failure" not in result, result
        return result

    def send(self, request_id, operation, **kwargs):
        self.child.stdin.write(encode(request_id=request_id, operation=operation, **kwargs))
        self.child.stdin.flush()

    def result(self, request_id):
        if request_id in self.unmatched:
            return self.unmatched.pop(request_id)
        for _ in range(10):
            result = self.next()
            if result["request_id"] == request_id:
                return result
            self.unmatched[result["request_id"]] = result
        raise AssertionError("Missing request ID " + str(request_id))

    def call(self, request_id, operation, **kwargs):
        self.send(request_id, operation, **kwargs)
        return self.result(request_id)

    def close(self):
        if self.child.poll() is None:
            self.child.terminate()
        self.child.communicate(timeout=6)


def success(frame):
    assert frame["ok"] and frame["error"] is None, frame
    return frame


def run(server_exe, client_exe, mode):
    endpoint = ("\\\\.\\pipe\\hh_mh_" if os.name == "nt" else "/tmp/hh_mh_") + uuid.uuid4().hex[:16]
    if os.name != "nt":
        endpoint += ".sock"

    def args(exe, role, *tail):
        return ([exe, "--", "message_hub_" + role, *tail]
                if mode == "multicall" else [exe, *tail])

    processes = []
    try:
        server = Process(args(server_exe, "server", endpoint, "3", "16", "2", "800"))
        processes.append(server)
        ready = success(server.next())
        assert ready["kind"] == KIND["ready"] and ready["workers"] == 3

        receiver = Process(args(client_exe, "client", endpoint))
        processes.append(receiver)
        assert success(receiver.next())["kind"] == KIND["ready"]
        sender = Process(args(client_exe, "client", endpoint))
        processes.append(sender)
        assert success(sender.next())["kind"] == KIND["ready"]

        handle = success(receiver.call(1, "register", address="host.send"))["handle"]
        reply = success(sender.call(2, "register", address="chat.reply"))["handle"]
        duplicate = receiver.call(3, "register", address="host.send")
        assert duplicate["error"]["type"] == "address_in_use", duplicate

        binary = bytes(range(256)) + b"\x00\xff\xc3\x28"
        receiver.send(4, "receive", handle=handle, timeout_ms=3000)
        assert success(receiver.call(5, "send", address="host.send",
                                     payload=binary))["message_id"]
        received = success(receiver.result(4))
        assert received["kind"] == KIND["data"] and received["payload"] == binary

        receiver.send(6, "receive", handle=handle, timeout_ms=3000)
        busy = receiver.call(7, "receive", handle=handle, timeout_ms=50)
        assert busy["error"]["type"] == "state_error"
        message_id = success(sender.call(8, "send", address="host.send",
                                        payload=binary, reply_address="chat.reply"))["message_id"]
        assert success(receiver.result(6))["message_id"] == message_id
        accepted = success(sender.call(9, "receive", handle=reply, timeout_ms=3000))
        delivered = success(sender.call(10, "receive", handle=reply, timeout_ms=3000))
        assert (accepted["status"], delivered["status"]) == ("accepted", "delivered")
        assert accepted["message_id"] == delivered["message_id"] == message_id

        # Regression: the CLI receive worker must release its active slot
        # before writing the result frame. The caller is entitled to issue the
        # next receive immediately, without a sleep/retry or state_error.
        for index in range(64):
            value = b"rapid-message-" + str(index).encode("ascii")
            sent = success(sender.call(1000 + index * 2, "send",
                                       address="host.send", payload=value))
            received = success(receiver.call(1001 + index * 2, "receive",
                                             handle=handle, timeout_ms=3000))
            assert received["kind"] == KIND["data"]
            assert received["message_id"] == sent["message_id"]
            assert received["payload"] == value

        timeout = receiver.call(11, "receive", handle=handle, timeout_ms=100)
        assert timeout["error"]["type"] == "timeout"
        success(receiver.call(12, "unregister", handle=handle))
        missing = sender.call(13, "send", address="host.send", payload=binary)
        assert missing["error"]["type"] == "address_not_found"
        success(sender.call(14, "close"))
        success(receiver.call(15, "close"))
        assert sender.child.wait(timeout=5) == receiver.child.wait(timeout=5) == 0
        print("message_hub_client_binary: PASS (" + mode + ")")
    finally:
        for process in reversed(processes):
            process.close()


if __name__ == "__main__":
    run(str(pathlib.Path(sys.argv[1]).resolve()),
        str(pathlib.Path(sys.argv[2]).resolve()), sys.argv[3])
