import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import queue
import threading
import unittest


RUNTIME = Path(sys.argv[1]).resolve()
FIXTURE = Path(sys.argv[2]).resolve()
sys.argv = [sys.argv[0]]


def original_error():
    return {
        "source": "provider",
        "operation": "request",
        "type": "http_error",
        "message": "HTTP request failed with status 429",
        "data": [{"status_code": 429, "body": {"retry": 10}}, None, True, 7, "detail", [1, 2]],
        "causes": [{
            "source": "transport", "operation": "send", "type": "system_error",
            "message": "Connection reset", "data": [{"code": 104, "api": "recv", "path": "socket"}], "causes": []
        }],
    }


class ProtocolTests(unittest.TestCase):
    RULE_ROOT = Path(__file__).resolve().parents[3] / "lib" / "model_protocol" / "src" / "tools_use"
    EDIT_ARGUMENTS = json.dumps({"edits": [
        {"path": "file.txt", "old_content": "before", "new_content": "after"}]})

    def raw_invoke_with_rule(self, response, endpoint, *, vendor="openai",
                             tool_index=None, path=None):
        payload = {
            "tool_call": response,
            "tool_definitions": self.definitions,
            "settings_path": str(self.settings),
            "tool_use_rule_path": str(path or self.RULE_ROOT / (vendor + ".json")),
            "tool_use_endpoint": endpoint,
        }
        if tool_index is not None:
            payload["tool_index"] = tool_index
        env = self.env.copy()
        env["TOOL_RUNTIME_FIXTURE_RESPONSE"] = '{"ok":true,"result":"success"}'
        process = subprocess.run([str(RUNTIME)], input=json.dumps(payload).encode(),
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 cwd=self.path, env=env, timeout=15)
        self.assertEqual(process.returncode, 0, process.stderr.decode(errors="replace"))
        return json.loads(process.stdout)

    def test_json_rule_completed_response_for_three_vendors_and_two_endpoints(self):
        for vendor in ("openai", "nanoGPT", "deepseek"):
            with self.subTest(vendor=vendor, endpoint="chat_completions"):
                response = {"choices": [{"message": {"tool_calls": [
                    {"id": "first", "type": "function", "function": {
                        "name": "edit_file", "arguments": self.EDIT_ARGUMENTS}},
                    {"id": "second", "type": "function", "function": {
                        "name": "edit_file", "arguments": self.EDIT_ARGUMENTS}},
                ]}}]}
                result = self.raw_invoke_with_rule(response, "chat_completions",
                                                   vendor=vendor, tool_index=1)
                self.assertEqual(result["tool_call"]["id"], "second")
                self.assertEqual(json.loads(result["tool_call"]["function"]["arguments"]),
                                 json.loads(self.EDIT_ARGUMENTS))
                self.assertEqual(result["result"]["tool_call_id"], "second")
                self.assertIsNone(json.loads(result["result"]["content"])["results"][0]["error"])
                ambiguous = self.raw_invoke_with_rule(response, "chat_completions",
                                                      vendor=vendor)
                self.assertEqual(json.loads(ambiguous["result"]["content"])["results"][0]["error"]
                                 ["operation"], "extract_tool_call")
            with self.subTest(vendor=vendor, endpoint="responses"):
                response = {"output": [
                    {"type": "message", "id": "ignored"},
                    {"type": "function_call", "call_id": "call-r", "name": "edit_file",
                     "arguments": self.EDIT_ARGUMENTS},
                ]}
                result = self.raw_invoke_with_rule(response, "responses", vendor=vendor)
                self.assertEqual(result["tool_call"]["id"], "call-r")
                self.assertIsNone(json.loads(result["result"]["content"])["results"][0]["error"])

    def test_json_rule_delta_stream_interleaves_calls_and_rejects_partial_stream(self):
        events = [
            {"choices": [{"delta": {"tool_calls": [
                {"index": 0, "id": "first", "function": {"name": "edit_file", "arguments": "{"}},
                {"index": 1, "id": "second", "function": {"name": "edit_file", "arguments": "{"}},
            ]}}]},
            {"choices": [{"delta": {"tool_calls": [
                {"index": 1, "function": {"arguments": "}"}},
                {"index": 0, "function": {"arguments": "}"}},
            ]}}]},
            {"choices": [{"finish_reason": "tool_calls"}]},
        ]
        for vendor in ("openai", "nanoGPT", "deepseek"):
            with self.subTest(vendor=vendor):
                result = self.raw_invoke_with_rule(events, "chat_completions",
                                                   vendor=vendor, tool_index=1)
                self.assertEqual(result["tool_call"]["id"], "second")
                self.assertEqual(result["tool_call"]["function"]["arguments"], "{}")
                partial = self.raw_invoke_with_rule(events[:-1], "chat_completions",
                                                    vendor=vendor, tool_index=1)
                error = json.loads(partial["result"]["content"])["results"][0]["error"]
                self.assertEqual(error["type"], "protocol_error")

    def test_json_rule_completed_item_stream_and_bad_path(self):
        events = [
            {"type": "response.output_item.done", "item": {
                "type": "message", "id": "ignored"}},
            {"type": "response.output_item.done", "item": {
                "type": "function_call", "call_id": "call-s", "name": "edit_file",
                "arguments": self.EDIT_ARGUMENTS}},
        ]
        output = self.raw_invoke_with_rule(events, "responses")
        self.assertEqual(output["tool_call"]["id"], "call-s")
        missing = self.raw_invoke_with_rule(events, "responses", path=self.path / "missing-rule.json")
        error = json.loads(missing["result"]["content"])["results"][0]["error"]
        self.assertEqual(error["operation"], "load_tool_rule")
        self.assertEqual(error["source"], "tool_runtime")

    def test_json_rule_stream_bootstrap_reads_path_and_waits_for_command(self):
        bootstrap = {
            "mode": "stream", "version": 1, "settings_path": str(self.settings),
            "tool_definitions": self.definitions,
            "tool_use_rule_path": str(self.RULE_ROOT / "deepseek.json"),
            "tool_use_endpoint": "chat_completions",
        }
        call = {"choices": [{"message": {"tool_calls": [
            {"id": "approved-1", "type": "function", "function": {
                "name": "edit_file", "arguments": self.EDIT_ARGUMENTS}}
        ]}}]}
        env = self.env.copy()
        env["TOOL_RUNTIME_FIXTURE_RESPONSE"] = '{"ok":true,"result":"success"}'
        commands = "\n".join([
            json.dumps(bootstrap),
            json.dumps({"command_id": 1, "tool_call": call}),
            json.dumps({"command_id": 2, "tool_call": call}),
        ]) + "\n"
        result = subprocess.run([str(RUNTIME)], input=commands, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, cwd=self.path, env=env,
                                text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        packets = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(len(packets), 2)
        self.assertEqual([packet["command_id"] for packet in packets], [1, 2])
        self.assertEqual([packet["tool_call"]["id"] for packet in packets],
                         ["approved-1", "approved-1"])

    def test_persistent_protocol_waits_and_flushes_each_result(self):
        env = self.env.copy()
        env["TOOL_RUNTIME_FIXTURE_RESPONSE"] = json.dumps({"ok": True, "result": "success"})
        process = subprocess.Popen([str(RUNTIME)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, cwd=self.path, env=env, text=True)
        packets = queue.Queue()
        reader = threading.Thread(target=lambda: [packets.put(line) for line in process.stdout], daemon=True)
        reader.start()
        try:
            bootstrap = {"mode": "stream", "version": 1, "settings_path": str(self.settings),
                         "tool_definitions": self.definitions}
            process.stdin.write(json.dumps(bootstrap) + "\n")
            process.stdin.flush()
            with self.assertRaises(queue.Empty):
                packets.get(timeout=0.1)
            self.assertIsNone(process.poll(), "Broker exited while waiting for a tool permit")
            for command_id in (1, 2):
                call = {"id": f"persistent-{command_id}", "type": "function", "function": {
                    "name": "edit_file", "arguments": self.EDIT_ARGUMENTS}}
                process.stdin.write(json.dumps({"command_id": command_id, "tool_call": call}) + "\n")
                process.stdin.flush()
                packet = json.loads(packets.get(timeout=5))
                self.assertEqual(packet["command_id"], command_id)
                self.assertEqual(packet["result"]["tool_call_id"], call["id"])
                self.assertIsNone(json.loads(packet["result"]["content"])["results"][0]["error"])
                self.assertIsNone(process.poll())
                with self.assertRaises(queue.Empty):
                    packets.get(timeout=0.1)
            process.stdin.close()
            self.assertEqual(process.wait(timeout=5), 0, process.stderr.read())
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            process.stdout.close()
            process.stderr.close()
            reader.join(timeout=5)

    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory(prefix="tool-runtime-test-", dir=RUNTIME.parent)
        cls.path = Path(cls.directory.name)
        cls.definitions = [
            {"type": "function", "function": {"name": "read", "parameters": {
                "type": "object", "properties": {"path": {"type": "string"}},
                "required": ["path"], "additionalProperties": False,
            }}},
            {"type": "function", "function": {"name": "edit_file", "parameters": {"type": "object"}}},
        ]
        cls.worker = cls.path / "worker.mjs"
        cls.worker.write_text(
            "process.stdin.resume(); process.stdin.on('end', () => {"
            "process.stdout.write(process.env.TOOL_RUNTIME_FIXTURE_RESPONSE || '{}');"
            "process.exitCode = Number(process.env.TOOL_RUNTIME_FIXTURE_EXIT_CODE || '0');"
            "});", encoding="utf-8")
        cls.node = shutil.which("node")
        cls.settings = cls.path / "settings.toml"
        cls.write_settings(cls.settings)
        cls.env = os.environ.copy()

    @classmethod
    def write_settings(cls, path, *, node=None, edit_file=None, tool_host=None,
                       edit_file_arguments=None, native_tools=None):
        node_path = node or (Path(cls.node) if cls.node else cls.path / "missing-node")
        values = {
            "node_executable": Path(node_path).as_posix(),
            "edit_file_executable": Path(edit_file or FIXTURE).as_posix(),
            "tool_host": Path(tool_host or cls.worker).as_posix(),
        }
        def command_entry(value, arguments=None):
            entry = f'{{ path = {json.dumps(str(value))}'
            if arguments is not None:
                entry += f', arguments = {json.dumps(arguments)}'
            return entry + ' }'

        lines = ["[runtime]"]
        for key, value in values.items():
            arguments = edit_file_arguments if key == "edit_file_executable" else None
            lines.append(f'{key} = {command_entry(value, arguments)}')
        if native_tools:
            lines.append("[runtime.native_tools]")
            for name, command in native_tools.items():
                lines.append(f'{json.dumps(name)} = {command_entry(command["path"], command.get("arguments"))}')
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return path

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def invoke(self, tool="edit_file", arguments=None, response=None, raw=None, overrides=None,
               exit_code=0, settings=None, definitions=None):
        env = self.env.copy()
        env["TOOL_RUNTIME_FIXTURE_RESPONSE"] = json.dumps(response if response is not None else {"ok": True, "result": "success"})
        env["TOOL_RUNTIME_FIXTURE_EXIT_CODE"] = str(exit_code)
        if overrides:
            env.update(overrides)
        if raw is None:
            if arguments is None:
                arguments = {"path": "file.txt"} if tool == "read" else json.loads(self.EDIT_ARGUMENTS)
            tool_call = {"id": "test-call", "type": "function", "function": {
                "name": tool, "arguments": json.dumps(arguments) if not isinstance(arguments, str) else arguments,
            }}
            raw = json.dumps({
                "tool_call": tool_call,
                "tool_definitions": self.definitions if definitions is None else definitions,
                "settings_path": str(settings or self.settings),
            }).encode()
        process = subprocess.run([str(RUNTIME)], input=raw, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 cwd=self.path, env=env, timeout=15)
        self.assertEqual(process.returncode, 0, process.stderr.decode(errors="replace"))
        outer = json.loads(process.stdout)
        envelope = json.loads(outer["result"]["content"])
        self.assertEqual(outer["tool_call"]["id"], outer["result"]["tool_call_id"])
        self.assertEqual(envelope["call_id"], outer["tool_call"]["id"])
        self.assertEqual(len(envelope["results"]), 1)
        item = envelope["results"][0]
        self.assertIn("value", item)
        self.assertIn("error", item)
        if item["error"] is not None:
            self.assertIsNone(item["value"])
            self.assertFalse(item["ok"])
            self.assert_schema(item["error"])
        else:
            self.assertTrue(item["ok"])
        return item

    def assert_schema(self, error):
        self.assertEqual(set(error), {"source", "operation", "type", "message", "data", "causes"})
        for field in ("source", "operation", "type", "message"):
            self.assertIsInstance(error[field], str)
        self.assertIsInstance(error["data"], list)
        self.assertIsInstance(error["causes"], list)
        for cause in error["causes"]:
            self.assert_schema(cause)

    def worker_required(self):
        if self.node is None:
            self.skipTest("Node.js is not available")

    def test_invalid_json_preserves_parser_diagnostics(self):
        error = self.invoke(raw=b'{"broken":')["error"]
        self.assertEqual(error["operation"], "parse_input")
        self.assertEqual(error["data"][0]["id"], 101)
        self.assertIn("byte", error["data"][0])
        self.assertEqual(error["data"][0]["input"], '{"broken":')

    def test_invalid_utf8_preserves_bytes(self):
        error = self.invoke(raw=b'\xff')["error"]
        self.assertEqual(error["data"][0]["input"], {"encoding": "bytes", "bytes": [255]})

    def test_tool_call_validation(self):
        error = self.invoke(raw=b'17')["error"]
        self.assertEqual(error["type"], "validation_error")
        self.assertEqual(error["data"][0]["input"], 17)

    def test_unknown_tool_retains_name(self):
        error = self.invoke(tool="unregistered")["error"]
        self.assertEqual(error["operation"], "find_tool_definition")
        self.assertEqual(error["data"][0]["tool"], "unregistered")

    def test_invalid_arguments_preserve_json_error(self):
        error = self.invoke(arguments='{"broken":')["error"]
        self.assertEqual(error["operation"], "parse_arguments")
        self.assertEqual(error["data"][0]["id"], 101)
        self.assertEqual(error["data"][0]["path"], "function.arguments")

    def test_independent_validation_errors_are_causes(self):
        error = self.invoke(tool="read", arguments={"extra": 3})["error"]
        self.assertEqual(error["type"], "validation_error")
        self.assertEqual(len(error["causes"]), 2)
        self.assertEqual({cause["data"][0]["path"] for cause in error["causes"]},
                         {"function.arguments.path", "function.arguments.extra"})

    def test_native_error_identity(self):
        error = original_error()
        self.assertEqual(self.invoke(response={"ok": False, "error": error})["error"], error)

    def test_native_independent_errors(self):
        first = original_error()
        second = original_error()
        second["source"] = "plugin_loader"
        error = self.invoke(response={"ok": False, "results": [
            {"ok": False, "error": first}, {"ok": False, "error": second}
        ]})["error"]
        self.assertEqual(error["causes"], [first, second])

    def test_native_success_has_null_error(self):
        payload = {"ok": True, "result": {"updated": 2}}
        item = self.invoke(response=payload)
        self.assertIsNone(item["error"])
        self.assertEqual(item["value"], payload)

    def test_native_success_accepts_zero_error_sentinel(self):
        payload = {"ok": True, "results": [{"ok": True, "error": 0, "note": "none"}]}
        item = self.invoke(response=payload)
        self.assertIsNone(item["error"])
        self.assertEqual(item["value"], payload)

    def test_zero_error_without_success_flag_remains_failure(self):
        item = self.invoke(response={"ok": False, "error": 0})
        self.assertEqual(item["error"]["type"], "tool_error")

    def test_batch_failure_retains_partial_success_and_metadata(self):
        original = original_error()
        completed = {"ok": True, "value": {"updated": 1}}
        error = self.invoke(response={"ok": False, "diagnostic": {"remaining": 1},
                           "results": [completed, {"error": original}]})["error"]
        self.assertEqual(error["causes"], [original])
        self.assertEqual(error["data"][0]["diagnostic"], {"remaining": 1})
        self.assertEqual(error["data"][0]["successful_results"], [{"index": 0, "result": completed}])
        self.assertEqual(error["data"][0]["failed_result_indexes"], [1])

    def test_read_batch_model_text_survives_runtime_success_and_partial_failure(self):
        line = "<path>src/a.ts</path>\n1: first\n2: second"
        missing = "<path>src/missing.ts</path>\n<error>not found</error>"
        def worker(payload):
            return {"ok": True, "readFiles": [], "result": {"role": "tool",
                "tool_call_id": "test-call", "content": json.dumps(payload)}}
        success = self.invoke(tool="read", response=worker({"ok": True, "modelText": line,
            "results": [{"filePath": "src/a.ts", "ok": True, "output": line}]}))
        self.assertIsNone(success["error"])
        self.assertEqual(success["value"]["modelText"], line)
        partial = self.invoke(tool="read", response=worker({"ok": False,
            "modelText": line + "\n\n" + missing,
            "results": [
                {"filePath": "src/a.ts", "ok": True, "output": line},
                {"filePath": "src/missing.ts", "ok": False, "error": {"message": "not found"}}]}))
        self.assertIsNotNone(partial["error"])
        self.assertEqual(partial["error"]["data"][0]["modelText"], line + "\n\n" + missing)
        self.assertEqual(partial["error"]["data"][0]["successful_results"][0]["index"], 0)

    def test_write_batch_model_text_and_per_file_results_cross_typescript_runtime(self):
        wrote = "<path>src/a.ts</path>\nWrote file successfully."
        denied = "<path>src/b.ts</path>\n<error>denied</error>"
        def worker(payload):
            return {"ok": True, "readFiles": [], "result": {"role": "tool",
                "tool_call_id": "test-call", "content": json.dumps(payload)}}
        write_definition = {"type": "function", "function": {
            "name": "write", "parameters": {"type": "object", "required": ["writes"],
                "additionalProperties": False,
                "properties": {"writes": {"type": "array", "minItems": 1,
                    "items": {"type": "object", "required": ["filePath", "content"]}}}}}}
        definitions = [*self.definitions, write_definition]
        request = {"writes": [{"filePath": "src/a.ts", "content": "one"},
            {"filePath": "src/b.ts", "content": "two"}]}
        success = self.invoke(tool="write", arguments=request, definitions=definitions,
            response=worker({"ok": True, "modelText": wrote,
                "results": [{"filePath": "src/a.ts", "ok": True}]}))
        self.assertIsNone(success["error"])
        self.assertEqual(success["value"]["modelText"], wrote)
        partial = self.invoke(tool="write", arguments=request, definitions=definitions,
            response=worker({"ok": False, "modelText": wrote + "\n\n" + denied,
                "results": [
                    {"filePath": "src/a.ts", "ok": True},
                    {"filePath": "src/b.ts", "ok": False, "error": {"message": "denied"}}]}))
        self.assertIsNotNone(partial["error"])
        self.assertEqual(partial["error"]["data"][0]["modelText"], wrote + "\n\n" + denied)
        self.assertEqual(partial["error"]["data"][0]["successful_results"][0]["index"], 0)
        self.assertEqual(partial["error"]["data"][0]["failed_result_indexes"], [1])

    def test_identical_independent_errors_are_retained(self):
        original = original_error()
        error = self.invoke(response={"ok": False, "results": [
            {"error": original}, {"error": original}
        ]})["error"]
        self.assertEqual(error["causes"], [original, original])

    def test_failed_exit_preserves_reported_error(self):
        original = original_error()
        error = self.invoke(response={"ok": False, "error": original}, exit_code=9)["error"]
        self.assertEqual(error["causes"], [original])
        self.assertEqual(error["data"][0]["process"]["exit_code"], 9)

    def test_nonzero_exit_is_failure(self):
        error = self.invoke(exit_code=23)["error"]
        self.assertEqual(error["type"], "process_error")
        self.assertEqual(error["data"][0]["process"]["exit_code"], 23)

    def test_exit_code_retains_native_width(self):
        error = self.invoke(exit_code=-1)["error"]
        self.assertEqual(error["data"][0]["process"]["exit_code"], 4294967295 if os.name == "nt" else 255)

    def test_missing_native_executable_preserves_path(self):
        missing = self.path / "missing-executable"
        settings = self.write_settings(self.path / "missing-native.toml", edit_file=missing)
        error = self.invoke(settings=settings)["error"]
        self.assertTrue(any(data.get("path") == str(missing) for data in error["data"] if isinstance(data, dict)))
        self.assertEqual(error["type"], "system_error")
        self.assertIn("code", error["data"][0])

    def test_native_command_prefix_shell_edit_file_and_path_only(self):
        tests = (
            ("Shell", ["--", "shell_tool", "--toolcall-stdin"],
             {"Shell": {"path": FIXTURE, "arguments": ["--", "shell_tool"]}}, None),
            ("edit_file", ["--", "edit_file", "--toolcall-stdin"],
             None, ["--", "edit_file"]),
            ("edit_file", ["--toolcall-stdin"], None, None),
            ("Shell", ["--", "shell_tool", "--toolcall-stdin"],
             {"Shell": {"path": FIXTURE,
                        "arguments": ["--", "shell_tool", "--toolcall-stdin", "--toolcall-stdin"]}}, None),
        )
        for index, (tool, expected, native_tools, edit_args) in enumerate(tests):
            with self.subTest(tool=tool, expected=expected, index=index):
                settings = self.write_settings(self.path / f'command-{index}.toml',
                                               edit_file_arguments=edit_args,
                                               native_tools=native_tools)
                definitions = [*self.definitions]
                if tool == "Shell":
                    definitions.append({"type": "function", "function": {
                        "name": "Shell", "parameters": {"type": "object"}}})
                item = self.invoke(tool=tool, settings=settings, definitions=definitions,
                                   overrides={"TOOL_RUNTIME_FIXTURE_EXPECTED_ARGS": json.dumps(expected)})
                self.assertIsNone(item["error"])

    def test_invalid_native_arguments_are_configuration_errors(self):
        for name, field, native_tools, edit_arguments in (
            ("edit", "runtime.edit_file_executable.arguments", None, 17),
            ("edit_item", "runtime.edit_file_executable.arguments", None, ["--", 17]),
            ("shell", "runtime.native_tools.Shell.arguments",
             {"Shell": {"path": FIXTURE, "arguments": "-- shell_tool"}}, None),
            ("shell_item", "runtime.native_tools.Shell.arguments",
             {"Shell": {"path": FIXTURE, "arguments": ["--", 17]}}, None),
        ):
            with self.subTest(name=name):
                settings = self.write_settings(self.path / f'invalid-{name}.toml',
                                               native_tools=native_tools,
                                               edit_file_arguments=edit_arguments)
                item = self.invoke(settings=settings)
                error = item["error"]
                self.assertEqual(error["source"], "tool_runtime")
                self.assertEqual(error["operation"], "load_runtime_requirements")
                self.assertEqual(error["type"], "configuration_error")
                self.assertEqual(error["data"][0]["field"], field)

    def test_common_and_standalone_native_executables(self):
        shared = os.environ.get("TOOL_RUNTIME_UNIFIED_EXE")
        standalone_shell = os.environ.get("TOOL_RUNTIME_STANDALONE_SHELL")
        standalone_edit = os.environ.get("TOOL_RUNTIME_STANDALONE_EDIT")
        if not (shared and standalone_shell and standalone_edit):
            self.skipTest("Set TOOL_RUNTIME_UNIFIED_EXE and both TOOL_RUNTIME_STANDALONE_* paths")

        shell_definitions = [*self.definitions, {"type": "function", "function": {
            "name": "Shell", "parameters": {"type": "object"}}}]
        shell_arguments = {"command": "echo HH_NATIVE_COMMAND_TEST", "description": "Shell compatibility",
                           "shell": "cmd" if os.name == "nt" else "sh"}
        for name, executable, prefix in (
            ("common", shared, ["--", "shell_tool"]),
            ("standalone", standalone_shell, []),
        ):
            with self.subTest(tool="Shell", mode=name):
                settings = self.write_settings(self.path / f'shell-{name}.toml', native_tools={
                    "Shell": {"path": executable, "arguments": prefix}})
                item = self.invoke(tool="Shell", arguments=shell_arguments, settings=settings,
                                   definitions=shell_definitions)
                self.assertIsNone(item["error"])
                self.assertIn("HH_NATIVE_COMMAND_TEST", item["value"]["output"])

        for name, executable, prefix in (
            ("common", shared, ["--", "edit_file"]),
            ("standalone", standalone_edit, []),
        ):
            with self.subTest(tool="edit_file", mode=name):
                target = self.path / f'compat-edit-{name}.txt'
                target.write_text("before", encoding="utf-8")
                settings = self.write_settings(self.path / f'edit-{name}.toml',
                                               edit_file=executable, edit_file_arguments=prefix)
                item = self.invoke(settings=settings, arguments={"edits": [{
                    "path": str(target), "old_content": "before", "new_content": "after"}]})
                self.assertIsNone(item["error"])
                self.assertTrue(item["value"]["results"][0]["ok"])
                self.assertEqual(target.read_text(encoding="utf-8"), "after")

                # Both modes must retain the rejection semantics, even though
                # legacy standalone emits numeric error and shared emits HHError.
                rejected = self.invoke(settings=settings, arguments={"edits": [{
                    "path": str(target), "old_content": "not present", "new_content": "changed"}]})
                self.assertEqual(target.read_text(encoding="utf-8"), "after")
                failure = rejected["error"]
                self.assertIsNotNone(failure)
                self.assertEqual(failure["source"], "tool_runtime")
                self.assertEqual(failure["type"], "dependency_error")
                if name == "common":
                    self.assertEqual(failure["causes"][0]["source"], "edit_file")
                else:
                    self.assertEqual(failure["causes"][0]["type"], "tool_error")

        # JSON batch requests use a single native invocation; the edit engine
        # must mutate both files while maintaining the original call_id.
        targets = [self.path / f'compat-batch-{index}.txt' for index in (1, 2)]
        for target in targets:
            target.write_text("before", encoding="utf-8")
        settings = self.write_settings(self.path / 'edit-common-batch.toml', edit_file=shared,
                                       edit_file_arguments=["--", "edit_file", "--toolcall-stdin"])
        batch_definitions = [self.definitions[0], {"type": "function", "function": {
            "name": "edit_file", "parameters": {"type": "object", "additionalProperties": False,
                "properties": {"edits": {"type": "array", "items": {"type": "object", "required": [
                    "path", "old_content", "new_content"]}}}, "required": ["edits"]}}}]
        item = self.invoke(settings=settings, arguments={"edits": [
            {"path": str(target), "old_content": "before", "new_content": "after"} for target in targets]},
            definitions=batch_definitions)
        self.assertIsNone(item["error"])
        self.assertEqual(len(item["value"]["results"]), 2)
        self.assertEqual([Path(result["path"]) for result in item["value"]["results"]], targets)
        self.assertTrue(all(target.read_text(encoding="utf-8") == "after" for target in targets))

        old_shape = self.invoke(settings=settings, arguments={
            "path": str(targets[0]), "old_content": "after", "new_content": "bad"},
            definitions=batch_definitions)
        self.assertIsNotNone(old_shape["error"])
        self.assertEqual(targets[0].read_text(encoding="utf-8"), "after")

        # A single-element edits array is the only one-edit calling convention.
        one_item = self.invoke(settings=settings, arguments={"edits": [{
            "path": str(targets[1]), "old_content": "after", "new_content": "done"}]},
            definitions=batch_definitions)
        self.assertIsNone(one_item["error"])
        self.assertEqual(one_item["value"]["results"][0]["path"], str(targets[1]))
        self.assertEqual(targets[1].read_text(encoding="utf-8"), "done")

        # Two edits to the same path must apply in order under one native call.
        same_path = self.invoke(settings=settings, arguments={"edits": [
            {"path": str(targets[0]), "old_content": "after", "new_content": "middle"},
            {"path": str(targets[0]), "old_content": "middle", "new_content": "final"}]},
            definitions=batch_definitions)
        self.assertIsNone(same_path["error"])
        self.assertEqual([row["path"] for row in same_path["value"]["results"]],
                         [str(targets[0]), str(targets[0])])
        self.assertEqual(targets[0].read_text(encoding="utf-8"), "final")
        targets[0].write_text("after", encoding="utf-8")

        # A failed later edit must not hide the successful path from the result.
        partial = self.invoke(settings=settings, arguments={"edits": [
            {"path": str(targets[0]), "old_content": "after", "new_content": "partial"},
            {"path": str(targets[1]), "old_content": "not-found", "new_content": "bad"}]},
            definitions=batch_definitions)
        self.assertIsNotNone(partial["error"])
        self.assertEqual(targets[0].read_text(encoding="utf-8"), "partial")
        self.assertEqual(targets[1].read_text(encoding="utf-8"), "done")
        successes = [item for detail in partial["error"]["data"] if isinstance(detail, dict)
                     for item in detail.get("successful_results", [])]
        self.assertTrue(any(item["index"] == 0 and item["result"]["path"] == str(targets[0])
                            for item in successes))

        # Keep the Tool Runtime process resident across two real native calls.
        bootstrap = {"mode": "stream", "version": 1, "settings_path": str(settings),
                     "tool_definitions": self.definitions}
        tool_call = {"id": "stream-edit", "type": "function", "function": {"name": "edit_file",
                     "arguments": json.dumps({"edits": [{"path": str(targets[0]),
                         "old_content": "after", "new_content": "final"}]})}}
        commands = "\n".join([json.dumps(bootstrap),
                              json.dumps({"command_id": 1, "tool_call": tool_call}),
                              json.dumps({"command_id": 2, "tool_call": tool_call})]) + "\n"
        for runtime_command in ([str(RUNTIME)], [str(shared), "--", "tool_runtime"]):
            with self.subTest(runtime_command=runtime_command):
                targets[0].write_text("after", encoding="utf-8")
                process = subprocess.run(runtime_command, input=commands, capture_output=True,
                                         text=True, cwd=self.path, timeout=20)
                self.assertEqual(process.returncode, 0, process.stderr)
                packets = [json.loads(line) for line in process.stdout.splitlines()]
                self.assertEqual([packet["command_id"] for packet in packets], [1, 2])
                self.assertEqual([packet["result"]["tool_call_id"] for packet in packets], ["stream-edit"] * 2)
                self.assertEqual(targets[0].read_text(encoding="utf-8"), "final")
                self.assertIsNotNone(json.loads(packets[1]["result"]["content"])["results"][0]["error"])

    def test_missing_definitions_is_protocol_error(self):
        tool_call = {"id": "test-call", "type": "function", "function": {
            "name": "edit_file", "arguments": "{}",
        }}
        raw = json.dumps({
            "tool_call": tool_call,
            "settings_path": str(self.settings),
        }).encode()
        error = self.invoke(raw=raw)["error"]
        self.assertEqual(error["operation"], "parse_input")
        self.assertEqual(error["type"], "validation_error")
        self.assertEqual(error["data"][0]["path"], "tool_definitions")

    def test_malformed_definitions_preserve_original_value(self):
        definitions = [{"broken": True}]
        error = self.invoke(definitions=definitions)["error"]
        self.assertEqual(error["operation"], "load_tool_definitions")
        self.assertEqual(error["type"], "protocol_error")
        self.assertEqual(error["data"][0]["index"], 0)
        self.assertEqual(error["data"][0]["value"], definitions[0])

    def test_unicode_definition_and_executable_paths(self):
        executable = self.path / ("công cụ" + FIXTURE.suffix)
        shutil.copy2(FIXTURE, executable)
        settings = self.write_settings(
            self.path / "unicode-paths.toml",
            edit_file=executable,
        )
        item = self.invoke(settings=settings)
        self.assertIsNone(item["error"])

    def test_worker_error_identity(self):
        self.worker_required()
        error = original_error()
        self.assertEqual(self.invoke(tool="read", response={"ok": False, "error": error})["error"], error)

    def test_worker_legacy_preserves_payload(self):
        self.worker_required()
        legacy = {"message": "Failed", "code": "EWORKER", "stack": "original stack", "path": "file.txt",
                  "body": {"details": [1, 2]}, "source_error": original_error()}
        error = self.invoke(tool="read", response={"ok": False, "error": legacy})["error"]
        self.assertEqual(error["causes"], [original_error()])
        self.assertEqual(error["data"][0], {key: value for key, value in legacy.items()
                                          if key not in ("message", "source_error")})

    def test_worker_success_has_null_error(self):
        self.worker_required()
        payload = {"ok": True, "result": {"text": "complete"}}
        item = self.invoke(tool="read", response={"ok": True, "readFiles": [],
                           "result": {"role": "tool", "content": json.dumps(payload)}})
        self.assertIsNone(item["error"])
        self.assertEqual(item["value"], payload)

    def test_web_is_registered_as_typescript_tool(self):
        self.worker_required()
        definitions = [
            *self.definitions,
            {"type": "function", "function": {
                "name": "web",
                "parameters": {"type": "object"},
            }},
        ]
        item = self.invoke(
            tool="web",
            arguments={"action": "search", "query": "example"},
            definitions=definitions,
            response={
                "ok": True,
                "readFiles": [],
                "result": {
                    "role": "tool",
                    "tool_call_id": "test-call",
                    "content": json.dumps({"ok": True, "value": {"action": "search"}}),
                },
            },
        )
        self.assertIsNone(item["error"])

    def test_worker_inner_error_identity(self):
        self.worker_required()
        error = original_error()
        item = self.invoke(tool="read", response={"ok": True, "readFiles": [],
                           "result": {"role": "tool", "content": json.dumps({"ok": False, "error": error})}})
        self.assertEqual(item["error"], error)

    def test_worker_missing_error_preserves_response(self):
        self.worker_required()
        response = {"ok": False, "diagnostic": {"status": 7}}
        error = self.invoke(tool="read", response=response)["error"]
        self.assertEqual(error["type"], "protocol_error")
        self.assertEqual(error["data"][0]["response"], response)

    def test_worker_invalid_stdout_preserves_parse_error(self):
        self.worker_required()
        error = self.invoke(tool="read", overrides={"TOOL_RUNTIME_FIXTURE_RESPONSE": "invalid json"})["error"]
        self.assertEqual(error["operation"], "parse_worker_response")
        self.assertEqual(error["data"][0]["stdout"], "invalid json")
        self.assertEqual(error["data"][0]["id"], 101)

    def test_worker_invalid_read_files(self):
        self.worker_required()
        error = self.invoke(tool="read", response={"ok": True, "readFiles": [7],
                           "result": {"role": "tool", "content": "{}"}})["error"]
        self.assertEqual(error["operation"], "merge_read_files")
        self.assertEqual(error["data"][0]["path"], "readFiles[0]")

    def test_worker_error_and_read_state_error_are_retained(self):
        self.worker_required()
        original = original_error()
        error = self.invoke(tool="read", response={"ok": True, "readFiles": [7],
                           "result": {"role": "tool", "content": json.dumps({"error": original})}})["error"]
        self.assertEqual(len(error["causes"]), 2)
        self.assertEqual(error["causes"][0], original)
        self.assertEqual(error["causes"][1]["operation"], "merge_read_files")


if __name__ == "__main__":
    unittest.main()
