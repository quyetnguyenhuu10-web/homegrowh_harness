import json
import os
import pathlib
import subprocess
import sys
import tempfile


def request(proc, **kwargs):
    proc.stdin.write(json.dumps(kwargs, ensure_ascii=False) + "\n")
    proc.stdin.flush()
    line = proc.stdout.readline()
    assert line, f"no reply from process (exit={proc.poll()})"
    result = json.loads(line)
    assert set(result) == {"value", "error"}, result
    if result["error"] is not None:
        assert set(result["error"]) == {"source", "operation", "type", "message", "data", "causes"}
        assert result["error"]["source"] == "file_lock"
    return result


def main(binary):
    with tempfile.TemporaryDirectory(prefix="hh-file-lock-") as folder:
        path = pathlib.Path(folder) / "tệp thử.json"
        original = '{"access":"full_access","unicode":"☃"}'
        path.write_text(original, encoding="utf-8")

        def child():
            return subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True, encoding="utf-8", bufsize=1)

        first = child()
        second = child()
        try:
            assert request(first, operation="read")["error"]["type"] == "state_error"
            assert request(first, operation="open", path=str(path))["value"] is True
            assert request(first, operation="open", path=str(path))["error"]["type"] == "state_error"
            assert request(first, operation="read")["value"] == original
            # External readers are allowed despite the native writer lock.
            assert path.read_text(encoding="utf-8") == original
            assert request(second, operation="open", path=str(path))["error"]["type"] == "system_error"
            assert request(first, operation="write")["error"]["type"] == "protocol_error"
            assert request(first, operation="write", text='{"access":"pending"}')["error"] is None
            assert request(first, operation="read")["value"] == '{"access":"pending"}'
            assert json.loads(path.read_text(encoding="utf-8"))["access"] == "pending"
            # Closing an uncommitted lease implicitly restores its snapshot.
            assert request(first, operation="close")["error"] is None
            first.wait(timeout=5)
            assert first.returncode == 0
            assert request(second, operation="open", path=str(path))["error"] is None
            assert request(second, operation="close")["error"] is None
            second.wait(timeout=5)
            assert path.read_text(encoding="utf-8") == original
            third = child()
            try:
                assert request(third, operation="open", path=str(path))["error"] is None
                assert request(third, operation="write", text="modified")["error"] is None
                third.stdin.close()  # EOF must perform RAII rollback.
                assert third.wait(timeout=5) == 0
                assert path.read_text(encoding="utf-8") == original
            finally:
                if third.poll() is None:
                    third.stdin.close()
                    third.wait(timeout=5)

            fourth = child()
            try:
                assert request(fourth, operation="open", path=str(path))["error"] is None
                assert request(fourth, operation="write", text="persistent")["error"] is None
                assert request(fourth, operation="commit")["error"] is None
                assert request(fourth, operation="write", text="temporary")["error"] is None
                # The most recently committed bytes are the rollback baseline.
                assert request(fourth, operation="close")["error"] is None
                assert fourth.wait(timeout=5) == 0
                assert path.read_text(encoding="utf-8") == "persistent"
            finally:
                if fourth.poll() is None:
                    fourth.stdin.close()
                    fourth.wait(timeout=5)

            fifth = child()
            try:
                assert request(fifth, operation="open", path=str(path))["error"] is None
                assert request(fifth, operation="write", text="reverted")["error"] is None
                assert request(fifth, operation="restore")["error"] is None
                assert request(fifth, operation="read")["value"] == "persistent"
                assert request(fifth, operation="close")["error"] is None
                assert fifth.wait(timeout=5) == 0
            finally:
                if fifth.poll() is None:
                    fifth.stdin.close()
                    fifth.wait(timeout=5)
        finally:
            for proc in (first, second):
                if proc.poll() is None:
                    proc.stdin.close()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        raise


if __name__ == "__main__":
    main(sys.argv[1])
    print("file_lock protocol: PASS")
