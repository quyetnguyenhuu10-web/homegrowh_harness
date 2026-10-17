"""Real Windows process+UI lifecycle test; no mouse/keyboard injection.

The Session test fixture offers --hold-visual: ComputerRegisterSession has
already returned successfully when COMPUTER_VISUAL_READY is printed.
"""
import ctypes
import os
from ctypes import wintypes
from pathlib import Path
import subprocess
import sys
import time


class ProcessEntry(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
kernel.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
kernel.Process32FirstW.restype = wintypes.BOOL
kernel.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
kernel.Process32NextW.restype = wintypes.BOOL
kernel.CloseHandle.argtypes = [wintypes.HANDLE]
kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel.OpenProcess.restype = wintypes.HANDLE
kernel.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
kernel.TerminateProcess.restype = wintypes.BOOL
user = ctypes.WinDLL("user32", use_last_error=True)
user.SystemParametersInfoW.argtypes = [
    wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT,
]
user.SystemParametersInfoW.restype = wintypes.BOOL


def processes():
    handle = kernel.CreateToolhelp32Snapshot(2, 0)
    if handle == ctypes.c_void_p(-1).value:
        raise OSError(ctypes.get_last_error(), "CreateToolhelp32Snapshot failed")
    entries = {}
    try:
        entry = ProcessEntry()
        entry.dwSize = ctypes.sizeof(entry)
        found = kernel.Process32FirstW(handle, ctypes.byref(entry))
        while found:
            entries[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile.lower())
            found = kernel.Process32NextW(handle, ctypes.byref(entry))
    finally:
        kernel.CloseHandle(handle)
    return entries


def descendants(test_pid):
    snapshot = processes()
    natives = [pid for pid, (parent, image) in snapshot.items()
               if parent == test_pid and image == "homegrowth_harness.exe"]
    overlays = [pid for pid, (parent, image) in snapshot.items()
                if parent in natives and image == "rippleoverlay.exe"]
    return natives, overlays


def exercise(test_exe, harness, abrupt):
    command = [str(test_exe), str(harness), "--hold-visual"]
    test = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, cwd=harness.parents[1])
    owned_pids = set()
    try:
        line = test.stdout.readline().strip()
        if line != "COMPUTER_VISUAL_READY":
            raise AssertionError(f"registration failed: {line!r}")
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            natives, overlays = descendants(test.pid)
            owned_pids.update(natives + overlays)
            if len(natives) == len(overlays) == 1:
                break
            time.sleep(0.05)
        else:
            raise AssertionError("Resident process + graphical overlay not running")
        if not abrupt:
            # Reproduce the reported failure: a separate Windows component
            # reloads the system cursor scheme while Computer Use remains
            # registered. The overlay must observe WM_SETTINGCHANGE and ask
            # its owner to re-apply Bibata, without closing or re-registering.
            if not user.SystemParametersInfoW(0x0057, 0, None, 0x0002):
                raise OSError(ctypes.get_last_error(), "External cursor scheme reload failed")
            logs = list(Path(os.environ["TEMP"]).glob(
                f"hh-computer-use-ui-{natives[0]}-*.log"))
            if len(logs) != 1:
                raise AssertionError(f"Expected exactly one resident overlay log: {logs}")
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                body = logs[0].read_text(encoding="utf-8", errors="replace")
                if "CURSOR_SCHEME_REAPPLIED" in body:
                    break
                time.sleep(0.05)
            else:
                raise AssertionError(f"Resident did not restore cursor after Windows reset: {body!r}")
            assert owned_pids.issubset(processes()), "Cursor reload killed Computer Use session"
            print("PASS: external SPI_SETCURSORS recovered without ending registered session")
        if abrupt:
            test.terminate()
        output, stderr = test.communicate(timeout=15)
        if not abrupt and test.returncode != 0:
            raise AssertionError(f"normal lifecycle failed: {output} {stderr}")
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            live = owned_pids.intersection(processes().keys())
            if not live:
                print(f"PASS: {'abrupt' if abrupt else 'normal'} Session termination closed overlay and resident")
                return
            time.sleep(0.05)
        raise AssertionError(f"orphan Computer Use / overlay PIDs: {sorted(live)}")
    finally:
        if test.poll() is None:
            test.terminate()
            test.wait(timeout=5)
        # Only terminate processes *created by this test* after a failure.
        for pid in owned_pids.intersection(processes().keys()):
            handle = kernel.OpenProcess(1, False, pid)
            if handle:
                kernel.TerminateProcess(handle, 1)
                kernel.CloseHandle(handle)
        if abrupt:
            # Test deliberately kills the owning process, which bypasses all
            # C++ destructors. Never let this destructive regression leave the
            # test machine's system-wide cursor replacement installed.
            if not user.SystemParametersInfoW(0x0057, 0, None, 0x0002):
                raise OSError(ctypes.get_last_error(), "Test cursor restoration failed")


def main():
    root = Path(__file__).resolve().parents[2]
    harness = (Path(sys.argv[1]) if len(sys.argv) > 1 else
               root / "executable/homegrowth_harness.exe").resolve()
    test_exe = (Path(sys.argv[2]) if len(sys.argv) > 2 else
                root / "Debug/sessions_v2_unrestricted_tool_test.exe").resolve()
    exercise(test_exe, harness, abrupt=False)
    exercise(test_exe, harness, abrupt=True)


if __name__ == "__main__":
    main()
