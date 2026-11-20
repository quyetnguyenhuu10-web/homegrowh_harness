"""Real Windows Job inheritance, normal exit and abrupt owner termination."""
import ctypes
import os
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


def parent_lifetime(owner: str, fixture: str) -> None:
    """A Host crash must revoke the Job even if the workspace keeps running."""
    with tempfile.TemporaryDirectory(prefix="hh-host-job-lifetime-") as directory:
        pid_file = Path(directory, "child.pid")
        go_file = Path(directory, "finish.txt")
        supervisor_pid_file = Path(directory, "supervisor.pid")
        bootstrap = (
            "import os,subprocess,sys,time,pathlib;"
            "p=subprocess.Popen([sys.argv[1],'--parent-pid',str(os.getpid()),"
            "'--',sys.argv[2],'parent',sys.argv[3],sys.argv[4]],cwd=sys.argv[6]);"
            "pathlib.Path(sys.argv[5]).write_text(str(p.pid));"
            "time.sleep(120)"
        )
        host = subprocess.Popen([sys.executable, "-c", bootstrap,
            owner, fixture, str(pid_file), str(go_file),
            str(supervisor_pid_file), directory], cwd=directory)
        handles = []
        try:
            deadline = time.monotonic() + 10
            while not pid_file.is_file() or not supervisor_pid_file.is_file():
                assert host.poll() is None, f"Test Host exited early: {host.returncode}"
                assert time.monotonic() < deadline, "Job child did not become ready"
                time.sleep(0.02)
            supervisor_pid = int(supervisor_pid_file.read_text())
            native_pid = int(pid_file.read_text())
            for pid in [supervisor_pid, native_pid]:
                handle = kernel32.OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE, False, pid)
                assert handle, f"Cannot open test-owned PID={pid}"
                handles.append(handle)
            host.terminate()
            host.wait(timeout=8)
            for pid, handle in zip([supervisor_pid, native_pid], handles):
                status = kernel32.WaitForSingleObject(handle, 7000)
                assert status == WAIT_OBJECT_0, f"Orphaned PID={pid} after Host crash: {status}"
            print("PASS: Host death revoked supervisor AND native child", supervisor_pid, native_pid)
        finally:
            if host.poll() is None:
                host.terminate()
                host.wait(timeout=8)
            for handle in handles:
                if kernel32.WaitForSingleObject(handle, 0) != WAIT_OBJECT_0:
                    kernel32.TerminateProcess(handle, 1)
                kernel32.CloseHandle(handle)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("job_owner_lifecycle.py <job_owner.exe> <fixture.exe>")
    exercise(sys.argv[1], sys.argv[2], False)
    exercise(sys.argv[1], sys.argv[2], True)
    parent_lifetime(sys.argv[1], sys.argv[2])
