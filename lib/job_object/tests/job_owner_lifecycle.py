"""Real Windows Job inheritance, normal exit and abrupt owner termination."""
import ctypes
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PROCESS_TERMINATE = 0x0001
SYNCHRONIZE = 0x00100000
WAIT_OBJECT_0 = 0
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
kernel32.OpenProcess.restype = ctypes.c_void_p
kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
kernel32.WaitForSingleObject.restype = ctypes.c_uint32
kernel32.TerminateProcess.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
kernel32.TerminateProcess.restype = ctypes.c_int
kernel32.CloseHandle.argtypes = [ctypes.c_void_p]


def exercise(owner: str, fixture: str, abrupt: bool) -> None:
    with tempfile.TemporaryDirectory(prefix="hh-job-object-") as directory:
        pid_file = Path(directory, "child.pid")
        go_file = Path(directory, "finish.txt")
        process = subprocess.Popen(
            [owner, "--", fixture, "parent", str(pid_file), str(go_file)],
            cwd=directory,
        )
        child_handle = None
        try:
            until = time.monotonic() + 9
            while not pid_file.is_file() or not pid_file.read_text().strip():
                if process.poll() is not None:
                    raise AssertionError(f"launcher exited too soon: {process.returncode}")
                if time.monotonic() > until:
                    raise AssertionError("Job child did not become ready")
                time.sleep(0.02)
            child_pid = int(pid_file.read_text())
            child_handle = kernel32.OpenProcess(
                SYNCHRONIZE | PROCESS_TERMINATE, False, child_pid
            )
            if not child_handle:
                raise AssertionError(f"cannot open test-owned child {child_pid}")
            if abrupt:
                process.terminate()  # Simulate unexpected closure of launcher.
                process.wait(timeout=8)
            else:
                go_file.write_text("exit")
                assert process.wait(timeout=8) == 23, "Exit code was not preserved"
            status = kernel32.WaitForSingleObject(child_handle, 5000)
            assert status == WAIT_OBJECT_0, (
                f"Orphaned worker PID={child_pid}: Job not closed (status={status})"
            )
            print("PASS:", "abrupt owner death" if abrupt else "normal CLI exit",
                  "terminated inherited worker", child_pid)
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=8)
            if child_handle:
                # Only the test's own fixture process can be cleaned up here.
                if kernel32.WaitForSingleObject(child_handle, 0) != WAIT_OBJECT_0:
                    kernel32.TerminateProcess(child_handle, 1)
                kernel32.CloseHandle(child_handle)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("job_owner_lifecycle.py <job_owner.exe> <fixture.exe>")
    exercise(sys.argv[1], sys.argv[2], False)
    exercise(sys.argv[1], sys.argv[2], True)
