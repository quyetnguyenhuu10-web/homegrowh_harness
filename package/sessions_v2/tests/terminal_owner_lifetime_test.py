"""Opt-in physical daemon restart test; all processes and paths are fixture-owned.

Usage: python terminal_owner_lifetime_test.py PROBE IMAGE RUNTIME [--multicall]
IMAGE must be rebuilt from the current source. No installed application is stopped.
"""
import base64
import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

probe, image, runtime = (str(Path(v).resolve()) for v in sys.argv[1:4])
multicall = "--multicall" in sys.argv[4:]
owner = "lifecycle" + uuid.uuid4().hex[:16]
root = Path(tempfile.mkdtemp(prefix="hh-terminal-owner-"))
workspace = root / "workspace"
workspace.mkdir()
logs = root / "logs" / owner
children = []


def run(*args):
    result = subprocess.run([probe, *map(str, args)], capture_output=True, text=True, timeout=25)
    if result.returncode:
        raise AssertionError((args, result.returncode, result.stdout, result.stderr))
    return result.stdout.strip()


def hub():
    endpoint = r"\\.\pipe\hh-terminal-owner-test-" + uuid.uuid4().hex
    address = "terminal.delta.fixture"
    process = subprocess.Popen([probe, "hub", endpoint, address], stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    children.append(process)
    assert process.stdout.readline().strip() == "ready"
    return process, endpoint, address


def scoped(ep, address):
    expected = "hh-terminal-v2-" + owner + "-g-" + hashlib.sha256((ep + "\0" + address).encode()).hexdigest()
    assert run("scope", owner, ep, address) == expected  # Native / SHA-256 wire conformance.
    return expected


def daemon(ep, address):
    name = scoped(ep, address)
    args = [image] + (["--", "terminal_runtime_v2"] if multicall else []) + [name, ep]
    process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    children.append(process)
    # Test-only readiness bound, not production recovery/polling.
    import ctypes
    deadline = time.monotonic() + 10
    while not ctypes.windll.kernel32.WaitNamedPipeW("\\\\.\\pipe\\" + name, 100):
        assert process.poll() is None, process.communicate()
        assert time.monotonic() < deadline, "daemon not ready"
        time.sleep(0.02)
    return process, name


def request(name, ep, address, operation="terminal_list", work=workspace):
    return json.loads(run(name, owner, work, runtime, logs, ep, address, operation))


def stopped(process):
    code = process.wait(timeout=35)
    stdout, stderr = process.communicate()
    assert code == 0, (code, stdout, stderr)
    return stdout


def pipe_removed(name):
    assert not ctypes.windll.kernel32.WaitNamedPipeW("\\\\.\\pipe\\" + name, 100), "stale terminal pipe"
    assert ctypes.windll.kernel32.GetLastError() == 2, "terminal endpoint still exists"


try:
    assert run("scope", owner, "", "") == "hh-terminal-v2-" + owner
    old_hub, ep1, addr = hub()
    old_daemon, name1 = daemon(ep1, addr)
    assert request(name1, ep1, addr)["ok"]
    started = request(name1, ep1, addr, "terminal_run")
    assert started["ok"], started
    assert started["value"]["started"] == 1, started
    # Establishing a new generation must neither reuse nor steal the old one.
    new_hub, ep2, addr2 = hub()
    new_daemon, name2 = daemon(ep2, addr2)
    assert name1 != name2
    assert request(name2, ep2, addr2)["ok"]
    rejected = request(name1, ep2, addr2)
    assert not rejected["ok"] and rejected["error"]["type"] == "permission_denied", rejected
    other_workspace = root / "other-workspace"
    other_workspace.mkdir()
    rejected = request(name1, ep1, addr, work=other_workspace)
    assert not rejected["ok"] and rejected["error"]["type"] == "permission_denied", rejected
    # Confirm real command completion and durable command output before owner exit.
    deadline = time.monotonic() + 20
    while True:
        listed = request(name1, ep1, addr)
        assert listed["ok"], listed
        files = list(logs.rglob("terminal.log")) if logs.exists() else []
        if files and any("OWNER_LIFETIME_TEST" in p.read_text(errors="replace") and
                         "status: completed" in p.read_text(errors="replace") for p in files):
            break
        assert time.monotonic() < deadline, (listed, files)
        time.sleep(0.05)
    # Wait for actual delta delivery, not just command-log completion.
    assert old_hub.stdout.readline().strip() == "completed"
    old_hub.stdin.close()
    old_hub.stdin = None
    frames = json.loads(stopped(old_hub))
    assert any(frame["kind"] == "completed" for frame in frames), frames
    output = b"".join(base64.b64decode(frame["bytesBase64"]) for frame in frames if frame["kind"] == "output")
    assert b"OWNER_LIFETIME_TEST" in output, frames
    stopped(old_daemon)
    pipe_removed(name1)
    assert not list(logs.rglob("terminal.log")), "old command logs leaked"
    assert new_daemon.poll() is None and request(name2, ep2, addr2)["ok"]
    # Abrupt owner exit must also wake its daemon's blocking receive.
    new_hub.kill()  # Only the exact fixture-owned process.
    new_hub.wait(timeout=10)
    stopped(new_daemon)
    pipe_removed(name2)
    third_hub, ep3, addr3 = hub()
    third_daemon, name3 = daemon(ep3, addr3)
    assert request(name3, ep3, addr3)["ok"]
    third_hub.stdin.close()
    third_hub.stdin = None
    stopped(third_hub)
    stopped(third_daemon)
    pipe_removed(name3)
    print("TERMINAL_OWNER_RESTART_ISOLATION=PASS")
finally:
    for process in reversed(children):
        if process.poll() is None:
            process.kill()  # Failure cleanup is restricted to this test's children.
        process.wait(timeout=10)
    shutil.rmtree(root)
