"""Production runtime locators, role isolation and Windows process image probe.

The check is intentionally independent of Host credentials, live provider and
PSEC availability. It validates the shipped runtime configs rather than mock
runtime TOML fixtures, and asks Windows which image a live child PID is using.
"""

import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib


def locator(value, base):
    assert isinstance(value, dict), value
    assert set(value) >= {"path", "arguments"}, value
    path = Path(value["path"])
    if not path.is_absolute():
        path = base / path
    arguments = value["arguments"]
    assert isinstance(arguments, list) and all(isinstance(x, str) for x in arguments)
    return path.resolve(), arguments


def assert_role(entry, base, executable, role):
    path, arguments = locator(entry, base)
    assert os.path.normcase(str(path)) == os.path.normcase(str(executable)), (role, path)
    assert arguments == ["--", role], (role, arguments)


def live_image_path(child):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    query = kernel.QueryFullProcessImageNameW
    query.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                      ctypes.POINTER(wintypes.DWORD)]
    query.restype = wintypes.BOOL
    destination = ctypes.create_unicode_buffer(32768)
    length = wintypes.DWORD(len(destination))
    # A subprocess handle remains valid even if Windows has already reaped
    # the process between Popen and QueryFullProcessImageNameW.
    assert query(wintypes.HANDLE(int(child._handle)), 0, destination,
                 ctypes.byref(length)), ctypes.WinError(ctypes.get_last_error())
    return Path(destination.value).resolve()


def main(repository, executable):
    configs = executable.parent.parent / "configs"
    assert (configs / "runtimev2.toml").is_file(), configs
    for config, roles in (
        ("runtimev2.toml", {
            "session_runtime_executable": "session_runtime_v2",
            "credential_executable": "credential",
            "tool_runtime_executable": "tool_runtime",
            "terminal_runtime_executable": "terminal_runtime_v2",
            "edit_file_executable": "edit_file",
        }),
    ):
        with (configs / config).open("rb") as source:
            settings = tomllib.load(source)
        runtime = settings["runtime"]
        for field, role in roles.items():
            assert_role(runtime[field], configs, executable, role)
        assert_role(runtime["native_tools"]["Shell"], configs, executable, "shell_tool")
        # JS runtime/Node must remain separate, not routed to a C++ module.
        for field, expected in (
            ("node_executable", executable.parent / "node" / "node.exe"),
            ("tool_host", executable.parent / "tool_runtime_tools" / "src" / "_runtime" / "tool_host_operation.public.js"),
            ("tool_definitions", repository / "package" / "tools" / "src" / "tool_definitions.json"
             if configs.resolve() == (repository / "configs").resolve()
             else executable.parent / "tool_runtime_tools" / "src" / "tool_definitions.json"),
        ):
            actual = Path(runtime[field]["path"])
            if not actual.is_absolute():
                actual = configs / actual
            assert actual.resolve() == expected.resolve() and actual.is_file(), (field, actual)
        assert (executable.parent / "job_owner.exe").is_file()
        if config == "runtimev2.toml":
            path, arguments = locator(runtime["native_terminal_launcher_executable"], configs)
            assert path == executable and arguments == [], (path, arguments)
            assert settings["permissions"]["read_execute_roots"] == ["C:/", "D:/"]

    # Host launches file_lock through a persistent JSONL subprocess. Verify
    # both distinct PID and the image resolved by Windows, not the argv text.
    with tempfile.TemporaryDirectory(prefix="hh-config-pid-") as folder:
        target = Path(folder) / "file-lock-probe.txt"
        target.write_text("fixture", encoding="utf-8")
        with subprocess.Popen(
            [str(executable), "--", "file_lock"], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", bufsize=1,
        ) as child:
            try:
                observed = live_image_path(child)
                assert observed == executable, (child.pid, observed, executable)
                assert child.pid != os.getpid()
                print(f"CHILD_IMAGE_PASS pid={child.pid} executable={observed}")
                child.stdin.write(json.dumps({"operation": "open", "path": str(target)}) + "\n")
                child.stdin.flush()
                reply = json.loads(child.stdout.readline())
                assert reply["error"] is None, reply
                child.stdin.write('{"operation":"close"}\n')
                child.stdin.flush()
                reply = json.loads(child.stdout.readline())
                assert reply["error"] is None, reply
                assert child.wait(timeout=5) == 0
            finally:
                if child.poll() is None:
                    child.stdin.close()
                    child.wait(timeout=5)

    # Tool Worker uses an independent invocation of the same on-disk image.
    # Keep stdin open until the Windows image query completes, then deliver
    # an invalid one-shot request to exercise its existing error boundary.
    with subprocess.Popen(
        [str(executable), "--", "tool_runtime"], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", bufsize=1,
    ) as worker:
        observed = live_image_path(worker)
        assert observed == executable, (worker.pid, observed, executable)
        assert worker.pid != os.getpid()
        stdout, stderr = worker.communicate(input="{}", timeout=10)
        assert worker.returncode is not None, (stdout, stderr)
        print(f"TOOL_WORKER_IMAGE_PASS pid={worker.pid} executable={observed}")

    print("PRODUCTION_CONFIG_PASS")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
