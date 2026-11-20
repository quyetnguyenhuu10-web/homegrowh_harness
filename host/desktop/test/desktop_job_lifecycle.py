"""Windows integration: launching Desktop directly still puts every backend in a Job.

Uses a fresh profile/database and only terminates the processes started here.
Existing user Desktop/Session processes are never touched.
"""
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import psutil


def wait_for(predicate, timeout=18.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.15)
    raise AssertionError("Desktop Job topology did not become ready")


def alive(process):
    return process is not None and process.is_running() and process.status() != psutil.STATUS_ZOMBIE


def children(process, fragment):
    if not alive(process):
        return []
    try:
        return [item for item in process.children()
                if fragment.lower() in " ".join(item.cmdline()).lower()]
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        return []


def exercise(root, electron):
    with tempfile.TemporaryDirectory(prefix="hh-desktop-job-test-") as directory:
        temporary = Path(directory)
        (temporary / "workspace").mkdir()
        mcp = temporary / "mcp.toml"
        mcp.write_text("# Empty test MCP registry\n", encoding="utf-8")
        env = os.environ.copy()
        env.pop("HH_CLI_JOB_BOUND", None)
        env.pop("HH_EXECUTABLE_DIR", None)
        env.pop("ELECTRON_RUN_AS_NODE", None)
        bootstrap_log = (temporary / "bootstrap.stderr").open("wb")
        launched = subprocess.Popen([
            str(electron), str(root / "host/desktop"), "--hidden",
            "--profile", str(temporary / "profile"),
            "--db-root", str(temporary / "database"),
            "--workspace", str(temporary / "workspace"),
            "--mcp-config", str(mcp),
        ], cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=bootstrap_log)
        owned = []
        try:
            assert launched.wait(timeout=12) == 0, "Initial Electron must re-exec under Job Owner"
            def find_outer():
                for process in psutil.process_iter(["name", "cmdline"]):
                    try:
                        if process.info["name"].lower() == "job_owner.exe" and (
                            str(temporary / "profile").lower()
                            in " ".join(process.info["cmdline"] or []).lower()):
                            return process
                    except (psutil.NoSuchProcess, psutil.AccessDenied, AttributeError):
                        continue
                return None

            try:
                outer = wait_for(find_outer)
            except AssertionError:
                bootstrap_log.flush()
                detail = (temporary / "bootstrap.stderr").read_text(errors="replace")
                active = [(p.pid, p.info["name"], p.info["cmdline"]) for p
                          in psutil.process_iter(["name", "cmdline"])
                          if (p.info["name"] or "").lower() in ("job_owner.exe", "electron.exe")]
                print("HOST_BOOT_DIAGNOSTIC", repr(detail[-4000:]), repr(active[-20:]), flush=True)
                raise
            owned.append(outer)
            desktop = wait_for(lambda: next(iter(children(outer, "host\\desktop")), None))
            owned.append(desktop)
            inner = wait_for(lambda: next(iter(children(desktop, "--parent-pid")), None))
            owned.append(inner)
            backend = wait_for(lambda: next(iter(children(inner, "dist\\backend\\main.mjs")), None))
            owned.append(backend)
            native = wait_for(lambda: next(iter(children(backend, "homegrowth_harness.exe")), None))
            owned.append(native)
            print("BOUND_REAL_DESKTOP", [(p.pid, p.name()) for p in owned], flush=True)

            # Simulate a truly abrupt Host crash. Outer Job closes on its Host
            # child's death; inner Job notices the retained parent process
            # handle and closes even if backend is still running.
            desktop.kill()
            desktop.wait(timeout=5)
            wait_for(lambda: all(not alive(p) for p in (outer, inner, backend, native)), 9)
            print("PASS: direct Desktop Host crash left no Job/native descendants", flush=True)
        finally:
            bootstrap_log.close()
            if launched.poll() is None:
                launched.kill()
                launched.wait(timeout=5)
            # Cleanup applies ONLY to PIDs recorded from this isolated test
            # topology, never to arbitrary user Desktop processes.
            for process in reversed(owned):
                if alive(process):
                    process.kill()
                    process.wait(timeout=5)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("desktop_job_lifecycle.py <repository> <electron.exe>")
    exercise(Path(sys.argv[1]), Path(sys.argv[2]))
