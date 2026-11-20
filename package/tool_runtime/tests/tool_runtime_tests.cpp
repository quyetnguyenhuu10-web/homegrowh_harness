#include "error/error.shared_leaf.h"
#include "platform/path_text.shared_leaf.h"
#include "platform/current_workspace.h"
#include "platform/read_json_file.h"
#include "tool_runtime.execution_process.support_public.h"
#include "runtime/normalize_result.h"
#include "runtime/runtime.h"
#include "tool_runtime.execution_dispatch.support_public.h"
#include "tool_runtime.execution_normalize.support_public.h"
#include "runtime/terminal_arguments.h"
#include "runtime/terminal_open.h"

#include <cerrno>
#include <iostream>
#include <string>

#if defined(_WIN32)
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <Windows.h>
#endif

using nlohmann::json;
using namespace tool_runtime;
using namespace tool_runtime::detail;

#define CHECK(expression)                                                                                    \
    do                                                                                                       \
    {                                                                                                        \
        if (!(expression))                                                                                   \
        {                                                                                                    \
            std::cerr << __func__ << ":" << __LINE__ << ": " << #expression << '\n';                         \
            return false;                                                                                    \
        }                                                                                                    \
    } while (false)

namespace
{
const json original_error = {
    {"source", "provider"},
    {"operation", "request"},
    {"type", "http_error"},
    {"message", "Rate limited"},
    {"data", json::array({{{"status_code", 429}, {"body", {{"retry", 10}}}},
                          nullptr,
                          true,
                          17,
                          "payload",
                          json::array({1, "two"})})},
    {"causes", json::array({{{"source", "transport"},
                             {"operation", "send"},
                             {"type", "system_error"},
                             {"message", "Connection reset"},
                             {"data", json::array({{{"code", 104}, {"api", "recv"}, {"path", "socket"}}})},
                             {"causes", json::array()}}})}};

bool has_payload(const Error& error, std::string_view key, const json& value)
{
    for (const auto& item : error.data)
    {
        if (item.is_object() && item.contains(key) && item.at(key) == value)
            return true;
    }
    for (const auto& cause : error.causes)
    {
        if (has_payload(cause, key, value))
            return true;
    }
    return false;
}

bool has_error_type(const Error& error, std::string_view type)
{
    if (error.type == type)
        return true;
    for (const auto& cause : error.causes)
        if (has_error_type(cause, type))
            return true;
    return false;
}

json call(std::string_view name)
{
    return {{"id", "test_call"}, {"type", "function"}, {"function", {{"name", name}, {"arguments", "{}"}}}};
}

#if defined(_WIN32)
Result<DWORD> handle_count()
{
    DWORD count = 0;
    if (!GetProcessHandleCount(GetCurrentProcess(), &count))
    {
        const DWORD code = GetLastError();
        Error error = make_system_error("test_handle_count", "GetProcessHandleCount",
                                        {static_cast<int>(code), std::system_category()});
        error.data[0]["code"] = code;
        return Result<DWORD>::failure(std::move(error));
    }
    return Result<DWORD>::success(std::move(count));
}
#endif

bool schema_round_trip()
{
    auto decoded = deserialize_error(original_error);
    CHECK(decoded.value && !decoded.error);
    CHECK(json(*decoded.value) == original_error);
    CHECK(json(*decoded.value).size() == 6);
    auto malformed = original_error;
    malformed["causes"][0]["data"] = json::object();
    auto rejected = deserialize_error(malformed);
    CHECK(!rejected.value && rejected.error);
    CHECK(rejected.error->type == "protocol_error");
    CHECK(has_payload(*rejected.error, "path", "error.causes[0]"));
    malformed = original_error;
    malformed["code"] = 5;
    CHECK(deserialize_error(malformed).error.has_value());
    auto success = Result<int>::success(3);
    auto failure = Result<int>::failure(make_error("test", "validation_error", "Test failure"));
    CHECK(success.value == 3 && !success.error);
    CHECK(!failure.value && failure.error);
    return true;
}

bool legacy_adapter_preserves_payload()
{
    json legacy = {{"code", "native_failure"},  {"message", "Cannot read"}, {"path", "file.txt"},
                   {"stack", "original stack"}, {"body", {{"detail", 7}}},  {"cause", original_error}};
    Error adapted = adapt_error(legacy, "worker", "invoke");
    CHECK(adapted.source == "worker" && adapted.operation == "invoke");
    CHECK(adapted.message == "Cannot read");
    CHECK(has_payload(adapted, "code", "native_failure"));
    CHECK(has_payload(adapted, "path", "file.txt"));
    CHECK(has_payload(adapted, "stack", "original stack"));
    CHECK(has_payload(adapted, "body", legacy["body"]));
    CHECK(adapted.causes.size() == 1 && json(adapted.causes[0]) == original_error);
    CHECK(json(adapted).size() == 6);
    CHECK(json(adapted).at("data").is_array());
    CHECK(!json(adapted).contains("cause"));
    CHECK(json(adapt_error(original_error, "ignored", "ignored")) == original_error);
    CHECK(adapt_error("literal error", "worker", "invoke").data[0] == "literal error");
    CHECK(adapt_error(19, "worker", "invoke").data[0] == 19);
    return true;
}

bool diagnostics_preserve_original_failure()
{
    auto parsed = parse_json("{bad json", "parse_input");
    CHECK(!parsed.value && parsed.error);
    CHECK(parsed.error->type == "protocol_error");
    CHECK(has_payload(*parsed.error, "id", 101));
    CHECK(has_payload(*parsed.error, "input", "{bad json"));
    CHECK(parsed.error->data[0].contains("byte"));
    const std::filesystem::filesystem_error exception("filesystem operation", "first", "second",
                                                      std::error_code(EACCES, std::generic_category()));
    Error error = exception_error("inspect_file", exception);
    CHECK(error.message == exception.what());
    CHECK(has_payload(error, "code", EACCES));
    CHECK(has_payload(error, "category", "generic"));
    CHECK(has_payload(error, "path", "first"));
    CHECK(has_payload(error, "path2", "second"));
    std::optional<Error> independent;
    append_error(independent, make_error("first", "io_error", "First"));
    append_error(independent, make_error("second", "io_error", "Second"));
    append_error(independent, make_error("third", "io_error", "Third"));
    CHECK(independent->causes.size() == 3);
    CHECK(independent->causes[0].operation == "first");
    const std::string invalid(1, static_cast<char>(0xff));
    auto bytes = parse_json(invalid, "parse_input");
    CHECK(bytes.error &&
          has_payload(*bytes.error, "input", {{"encoding", "bytes"}, {"bytes", json::array({255})}}));
    CHECK(!json(*bytes.error).dump().empty());
    return true;
}

bool worker_and_native_forward_errors()
{
    process_result_view view;
    view.started = true;
    view.exit_code = 0;
    view.stdout_text = json{{"ok", false}, {"error", original_error}}.dump();
    auto native = normalize_tool(call("edit_file"), view);
    CHECK(native.error && json(*native.error) == original_error);
    auto worker = normalize_tool(call("read"), view);
    CHECK(worker.error && json(*worker.error) == original_error);
    view.stdout_text =
        json{{"ok", false}, {"error", {{"message", "Failure"}, {"code", 5}, {"api", "worker_api"}}}}.dump();
    worker = normalize_tool(call("read"), view);
    CHECK(worker.error && has_payload(*worker.error, "code", 5));
    CHECK(has_payload(*worker.error, "api", "worker_api"));
    worker = normalize_tool(call("Shell"), view);
    CHECK(worker.error && has_payload(*worker.error, "code", 5));
    view.stdout_text = "not json";
    view.stderr_text = "original stderr";
    worker = normalize_tool(call("read"), view);
    CHECK(worker.error && has_payload(*worker.error, "stderr", "original stderr"));
    CHECK(has_payload(*worker.error, "id", 101));
    view.stdout_text =
        json{{"ok", true}, {"result", {{"content", "{}"}}}, {"readFiles", json::array({3})}}.dump();
    worker = normalize_tool(call("read"), view);
    CHECK(worker.error && worker.error->operation == "merge_read_files");
    CHECK(has_payload(*worker.error, "path", "readFiles[0]"));
    view.stdout_text = json{
        {"ok", true},
        {"result", {{"content", json{{"error", original_error}}.dump()}}},
        {"readFiles",
         json::array({3})}}.dump();
    worker = normalize_tool(call("read"), view);
    CHECK(worker.error && worker.error->causes.size() == 2);
    CHECK(json(worker.error->causes[0]) == original_error);
    CHECK(worker.error->causes[1].operation == "merge_read_files");
    view.stdout_text = json{{"ok", false}, {"error", original_error}}.dump();
    view.exit_code = 9;
    native = normalize_tool(call("edit_file"), view);
    CHECK(native.error && native.error->type == "dependency_error");
    CHECK(native.error->data[0]["process"]["exit_code"] == 9);
    CHECK(native.error->causes.size() == 1 && json(native.error->causes[0]) == original_error);
    view.exit_code = 0;
    view.error = make_system_error("read_process_output", "ReadFile", {5, std::system_category()});
    native = normalize_tool(call("edit_file"), view);
    CHECK(native.error && native.error->causes.size() == 2);
    CHECK(json(native.error->causes[1]) == original_error);
    view.error.reset();
    view.stdout_text = "{}";
    view.exit_code = 23;
    native = normalize_tool(call("edit_file"), view);
    CHECK(native.error && native.error->type == "process_error");
    CHECK(native.error->data[0]["process"]["exit_code"] == 23);
    return true;
}

bool independent_errors_survive_results()
{
    json other = original_error;
    other["source"] = "plugin_loader";
    other["operation"] = "invoke";
    auto payload = normalize_result_payload(
        json{{"ok", false},
             {"results",
              json::array({{{"ok", false}, {"error", original_error}}, {{"ok", false}, {"error", other}}})}},
        "native", "invoke");
    CHECK(payload.error && payload.error->causes.size() == 2);
    CHECK(json(payload.error->causes[0]) == original_error);
    CHECK(json(payload.error->causes[1]) == other);
    payload = normalize_result_payload(json{{"ok", false},
                                            {"error", original_error},
                                            {"results", json::array({{{"ok", false}, {"error", other}}})}},
                                       "native", "invoke");
    CHECK(payload.error && payload.error->causes.size() == 2);
    payload = normalize_result_payload(
        json{{"results", json::array({{{"error", original_error}}, {{"error", original_error}}})}}, "native",
        "invoke");
    CHECK(payload.error && payload.error->causes.size() == 2);
    CHECK(json(payload.error->causes[0]) == original_error);
    CHECK(json(payload.error->causes[1]) == original_error);
    const json completed = {{"ok", true}, {"value", {{"updated", 1}}}};
    payload =
        normalize_result_payload(json{{"ok", false},
                                      {"diagnostic", {{"remaining", 1}}},
                                      {"results", json::array({completed, {{"error", original_error}}})}},
                                 "native", "invoke");
    CHECK(payload.error && payload.error->causes.size() == 1);
    CHECK(json(payload.error->causes[0]) == original_error);
    CHECK(has_payload(*payload.error, "diagnostic", {{"remaining", 1}}));
    CHECK(has_payload(*payload.error, "successful_results",
                      json::array({{{"index", 0}, {"result", completed}}})));
    CHECK(has_payload(*payload.error, "failed_result_indexes", json::array({1})));
    // Regression: two rejected edits have no successes, but still carry
    // the authoritative indexes and an explicitly empty success array.
    payload = normalize_result_payload(
        json{{"call_id", "hh_call_example/child/0"},
             {"tool", "edit_file"},
             {"version", 1},
             {"ok", false},
             {"results",
              json::array({{{"ok", false}, {"error", original_error}}, {{"ok", false}, {"error", other}}})}},
        "tool_runtime", "invoke");
    CHECK(payload.error && payload.error->causes.size() == 2);
    CHECK(has_payload(*payload.error, "successful_results", json::array()));
    CHECK(has_payload(*payload.error, "failed_result_indexes", json::array({0, 1})));
    return true;
}

bool zero_error_is_success_only_when_ok_true()
{
    auto payload = normalize_result_payload(
        json{{"ok", true},
             {"results",
              json::array({{{"ok", true}, {"error", static_cast<std::uint32_t>(0)}, {"note", "none"}}})}},
        "edit_file", "invoke");
    CHECK(payload.value && !payload.error);

    payload = normalize_result_payload(json{{"ok", false}, {"error", 0}}, "edit_file", "invoke");
    CHECK(payload.error);
    CHECK(payload.error->type == "tool_error");

    payload = normalize_result_payload(json{{"error", 0}}, "edit_file", "invoke");
    CHECK(payload.error);
    CHECK(payload.error->type == "tool_error");
    return true;
}

bool native_command_prefix_and_batch()
{
    runtime_requirements requirements;
    requirements.native_tools.emplace(
        "Shell", executable_command{"homegrowth_harness.exe",
                                    {"--", "shell_tool", "--toolcall-stdin", "--toolcall-stdin"}});
    auto shell = call("Shell");
    shell["function"]["arguments"] = json::array({{{"command", "echo one"}}, {{"command", "echo two"}}});
    auto shell_plan = dispatch_tool(shell, requirements);
    CHECK(shell_plan.value && !shell_plan.error);
    CHECK(shell_plan.value->executable == std::filesystem::path("homegrowth_harness.exe"));
    CHECK(shell_plan.value->arguments == std::vector<std::string>({"--", "shell_tool", "--toolcall-stdin"}));
    const auto input = json::parse(shell_plan.value->stdin_data);
    CHECK(input.at("version") == 1 && input.at("call_id") == "test_call");
    CHECK(input.at("tool") == "Shell");
    CHECK(input.at("arguments").at("requests") ==
          json::array({{{"command", "echo one"}}, {{"command", "echo two"}}}));

    requirements.native_tools.emplace("edit_file", executable_command{"edit_file.exe", {}});
    auto edit_call = call("edit_file");
    const json edits = json::array({{{"path", "same.txt"}, {"old_content", "a"}, {"new_content", "b"}},
                                    {{"path", "same.txt"}, {"old_content", "b"}, {"new_content", "c"}},
                                    {{"path", "other.txt"}, {"old_content", "x"}, {"new_content", "y"}}});
    edit_call["function"]["arguments"] = json{{"edits", edits}};
    auto edit_plan = dispatch_tool(edit_call, requirements);
    CHECK(edit_plan.value && !edit_plan.error);
    CHECK(edit_plan.value->arguments == std::vector<std::string>({"--toolcall-stdin"}));
    CHECK(json::parse(edit_plan.value->stdin_data).at("call_id") == "test_call");
    CHECK(json::parse(edit_plan.value->stdin_data).at("arguments").at("requests") == edits);
    auto one_edit = edit_call;
    one_edit["function"]["arguments"] = json{{"edits", json::array({edits[0]})}};
    auto one_plan = dispatch_tool(one_edit, requirements);
    CHECK(one_plan.value && !one_plan.error);
    CHECK(json::parse(one_plan.value->stdin_data).at("arguments").at("requests").size() == 1);
    auto old_edit = call("edit_file");
    old_edit["function"]["arguments"] = edits[0];
    CHECK(dispatch_tool(old_edit, requirements).error.has_value());
    auto empty_edit = call("edit_file");
    empty_edit["function"]["arguments"] = json{{"edits", json::array()}};
    CHECK(dispatch_tool(empty_edit, requirements).error.has_value());
    return true;
}

bool terminal_prepare_is_pure_and_validated()
{
    const auto workspace = std::filesystem::current_path();
    const std::string terminal_id = "term-0123456789abcdef";
    for (const auto* name : {"TerminalRun", "TerminalInput", "TerminalManager", "TerminalStatus",
                             "TerminalList", "TerminalKill"})
        CHECK(is_terminal_tool(name));
    CHECK(!is_terminal_tool("TerminalWrite"));
    CHECK(!is_terminal_tool("TerminalResize"));
    CHECK(!is_terminal_tool("TerminalFake"));
    auto list = terminal_arguments("TerminalList", json::object());
    CHECK(list.value && !list.error && list.value->at("action") == "list");
    auto list_plan = prepare_terminal_open(*list.value, workspace);
    CHECK(list_plan.value && !list_plan.error && list_plan.value->at("operation") == "terminal_list");
    CHECK(!prepare_terminal_open({{"action", "list"}, {"conversationId", "foreign"}}, workspace).value);
    auto run = terminal_arguments("TerminalRun", {{"commands", json::array({"echo READY"})}});
    CHECK(run.value && !run.error && run.value->at("action") == "run");
    auto created = prepare_terminal_open(*run.value, workspace);
    CHECK(created.value && !created.error);
    CHECK(created.value->at("operation") == "terminal_run");
    CHECK(created.value->at("commands") == json::array({"echo READY"}));
    CHECK(!created.value->contains("terminalId") && !created.value->contains("stopBefore"));
    CHECK(created.value->at("pty") == true);
    CHECK(created.value->at("sandbox") == true);
    auto unsandboxed = prepare_terminal_open(
        {{"action", "run"}, {"commands", json::array({"echo OUTSIDE"})}, {"sandbox", false}}, workspace);
    CHECK(unsandboxed.value && !unsandboxed.error && unsandboxed.value->at("sandbox") == false);
    for (const auto& invalid : {json("false"), json(0), json(nullptr), json::object(), json::array()})
        CHECK(prepare_terminal_open(
                  {{"action", "run"}, {"commands", json::array({"echo INVALID"})}, {"sandbox", invalid}},
                  workspace)
                  .error.has_value());
    CHECK(created.value->at("columns") == 120 && created.value->at("rows") == 30);
    CHECK(created.value->at("working_directory") == path_text(workspace));
    CHECK(!created.value->at("executable").get<std::string>().empty());
    CHECK(created.value->at("arguments").is_array());
    auto pipe = prepare_terminal_open(
        {{"action", "run"}, {"commands", json::array({"echo PIPE"})}, {"pty", false}}, workspace);
    CHECK(pipe.value && !pipe.error && pipe.value->at("pty") == false);

    const auto batch = json::array({"echo FIRST", "echo SECOND", "echo THIRD"});
    auto new_batch =
        prepare_terminal_open({{"action", "run"}, {"commands", batch}, {"yield_time_ms", 220}}, workspace);
    CHECK(new_batch.value && new_batch.value->at("commands") == batch &&
          new_batch.value->at("yield_time_ms") == 220);
    // TerminalRun cannot use any prior terminalId as a shell template.
    auto forbidden_id = terminal_arguments(
        "TerminalRun", {{"terminalId", terminal_id}, {"commands", batch}, {"yield_time_ms", 300000}});
    CHECK(forbidden_id.value && !forbidden_id.error);
    CHECK(prepare_terminal_open(*forbidden_id.value, workspace).error.has_value());
    auto explicit_run = prepare_terminal_open(
        {{"action", "run"}, {"commands", batch}, {"pty", false}, {"yield_time_ms", 300000}}, workspace);
    CHECK(explicit_run.value && !explicit_run.error && !explicit_run.value->contains("terminalId") &&
          explicit_run.value->at("yield_time_ms") == 300000);
    for (const char* forbidden : {"command", "stopBefore", "rows", "columns", "executable", "arguments"})
    {
        auto args = json{{"action", "run"}, {"commands", json::array({"echo NEXT"})}};
        args[forbidden] = "bad";
        CHECK(prepare_terminal_open(args, workspace).error.has_value());
    }
    for (const auto& invalid :
         {json::array(), json::array({""}), json::array({3}), json::array({"ok", nullptr})})
    {
        CHECK(prepare_terminal_open({{"action", "run"}, {"commands", invalid}}, workspace).error.has_value());
    }
    auto large = json::array();
    for (int i = 0; i < 33; ++i)
        large.push_back("echo MORE");
    CHECK(prepare_terminal_open({{"action", "run"}, {"commands", large}}, workspace).error.has_value());
    for (const auto& invalid : {json(-1), json(300001), json(1.5), json("300"), json(nullptr), json(true)})
    {
        CHECK(prepare_terminal_open(
                  {{"action", "run"}, {"commands", json::array({"echo RUN"})}, {"yield_time_ms", invalid}},
                  workspace)
                  .error.has_value());
    }
    CHECK(
        prepare_terminal_open(
            {{"action", "run"}, {"commands", json::array({"echo RUN"})}, {"resume_after_ms", 100}}, workspace)
            .error.has_value());
    CHECK(terminal_arguments("TerminalRun", {{"action", "run"}, {"commands", batch}}).error.has_value());

    auto mapped_input = terminal_arguments("TerminalInput", {{"terminalId", terminal_id}, {"text", "Y\n"}});
    CHECK(mapped_input.value && !mapped_input.error && mapped_input.value->at("action") == "input");
    auto input = prepare_terminal_open(*mapped_input.value, workspace);
    CHECK(input.value && !input.error);
    CHECK(input.value->at("terminalId") == terminal_id);
    CHECK(input.value->at("action") == "input" && !input.value->contains("commandId"));
    CHECK(input.value->at("bytes") == json::array({89, 10}));
    CHECK(!input.value->contains("text"));
    for (const auto& invalid : {json(0), json(-1), json("1"), json(1.4)})
    {
        CHECK(prepare_terminal_open(
                  {{"action", "input"}, {"terminalId", terminal_id}, {"commandId", invalid}, {"text", "OK"}},
                  workspace)
                  .error.has_value());
    }
    CHECK(prepare_terminal_open(
              {{"action", "input"}, {"terminalId", terminal_id}, {"commandId", 1}, {"text", "OK"}}, workspace)
              .error.has_value());
    for (const auto& invalid : {json(""), json(nullptr), json(10)})
    {
        CHECK(prepare_terminal_open({{"action", "input"}, {"terminalId", terminal_id}, {"text", invalid}},
                                    workspace)
                  .error.has_value());
    }
    CHECK(
        prepare_terminal_open(
            {{"action", "input"}, {"terminalId", terminal_id}, {"text", std::string(65537, 'a')}}, workspace)
            .error.has_value());
    CHECK(prepare_terminal_open(
              {{"action", "input"}, {"terminalId", terminal_id}, {"text", "OK"}, {"yield_time_ms", 2}},
              workspace)
              .error.has_value());
    CHECK(prepare_terminal_open({{"action", "write"}, {"terminalId", terminal_id}, {"commands", batch}},
                                workspace)
              .error.has_value());

    auto manager = prepare_terminal_open({{"action", "manager"}, {"terminalId", terminal_id}}, workspace);
    CHECK(manager.value && !manager.error && manager.value->at("operation") == "terminal_manager");
    CHECK(prepare_terminal_open({{"action", "manager"}}, workspace).value.has_value());
    CHECK(
        prepare_terminal_open(
            {{"action", "manager"}, {"terminalIds", json::array({terminal_id, "term-12345678"})}}, workspace)
            .value.has_value());
    CHECK(
        prepare_terminal_open(
            {{"action", "manager"}, {"terminalId", terminal_id}, {"terminalIds", json::array({terminal_id})}},
            workspace)
            .error.has_value());
    CHECK(prepare_terminal_open(
              {{"action", "manager"}, {"terminalIds", json::array({terminal_id, terminal_id})}}, workspace)
              .error.has_value());
    CHECK(prepare_terminal_open({{"action", "manager"}, {"terminalIds", json::array()}}, workspace)
              .error.has_value());
    auto kill = prepare_terminal_open({{"action", "kill"}, {"terminalId", terminal_id}}, workspace);
    CHECK(kill.value && !kill.error && kill.value->at("action") == "kill");
    CHECK(prepare_terminal_open({{"action", "interrupt"}, {"terminalId", terminal_id}}, workspace)
              .error.has_value());
    auto close = prepare_terminal_open({{"action", "close"}, {"terminalId", terminal_id}}, workspace);
    CHECK(close.value && !close.error && close.value->at("action") == "close");
    CHECK(
        prepare_terminal_open(
            {{"action", "run"}, {"commands", json::array({"echo TEST"})}, {"shell", "arbitrary"}}, workspace)
            .error.has_value());
    CHECK(prepare_terminal_open({{"action", "run"},
                                 {"commands", json::array({"echo TEST"})},
                                 {"workdir", "nonexistent-directory-72639"}},
                                workspace)
              .error.has_value());
    return true;
}

bool process_failures_are_structured(const std::filesystem::path& fixture)
{
    const auto directory = fixture.parent_path();
    auto missing = process::run(directory / "missing-tool-runtime-fixture", {}, directory, "");
    CHECK(!missing.started && missing.error);
    CHECK(missing.error->type == "system_error");
#if defined(_WIN32)
    CHECK(has_payload(*missing.error, "api", "CreateProcessW"));
    CHECK(has_payload(*missing.error, "code", ERROR_FILE_NOT_FOUND));
#else
    CHECK(has_payload(*missing.error, "api", "execv"));
    CHECK(has_payload(*missing.error, "code", ENOENT));
#endif
    CHECK(has_payload(*missing.error, "path", path_text(directory / "missing-tool-runtime-fixture")));
    process_result_view view;
    view.error = std::move(missing.error);
    auto normalized = normalize_tool(call("edit_file"), view);
    CHECK(normalized.error && normalized.error->type == "dependency_error");
    CHECK(normalized.error->causes.size() == 1);
    CHECK(normalized.error->causes[0].operation == "start_process");
    auto invalid_directory = process::run(fixture, {"echo"}, directory / "missing-directory", "");
    CHECK(!invalid_directory.started && invalid_directory.error);
    CHECK(has_payload(*invalid_directory.error, "working_directory",
                      path_text(directory / "missing-directory")));
#if defined(_WIN32)
    auto invalid_utf8 = process::run(fixture, {std::string(1, static_cast<char>(0xff))}, directory, "");
    CHECK(invalid_utf8.error && has_payload(*invalid_utf8.error, "api", "MultiByteToWideChar"));
    CHECK(has_payload(*invalid_utf8.error, "code", ERROR_NO_UNICODE_TRANSLATION));
    CHECK(!json(*invalid_utf8.error).dump().empty());
#endif
    auto null_argument = process::run(fixture, {std::string("a\0b", 3)}, directory, "");
    CHECK(null_argument.error && null_argument.error->type == "validation_error");
    return true;
}

bool process_io_and_cleanup(const std::filesystem::path& fixture)
{
    const auto directory = fixture.parent_path();
    const std::string input(256 * 1024, 'x');
    auto output = process::run(fixture, {"streams"}, directory, input);
    CHECK(output.started && !output.error && output.exit_code == 0);
    CHECK(output.stdout_text == input && output.stderr_text == input);
    const auto bounded =
        process::run(fixture, {"streams"}, directory, input, std::chrono::milliseconds::zero(), 2048);
    CHECK(bounded.started && !bounded.error && bounded.exit_code == 0);
    CHECK(bounded.stdout_truncated && bounded.stderr_truncated);
    CHECK(bounded.stdout_text == std::string(2048, 'x'));
    CHECK(bounded.stderr_text == std::string(2048, 'x'));
    const auto timed = process::run(fixture, {"sleep"}, directory, "", std::chrono::milliseconds(150));
#if defined(_WIN32)
    CHECK(timed.started && timed.timed_out && timed.error);
    CHECK(has_error_type(*timed.error, "timeout"));
    CHECK(has_payload(*timed.error, "code", WAIT_TIMEOUT));
#else
    CHECK(timed.started && timed.timed_out && !timed.error);
#endif
    auto closed = process::run(fixture, {"no-input"}, directory, input);
    CHECK(closed.started && closed.error);
    CHECK(closed.error->operation == "write_process_input");
    const std::vector<std::string> arguments{"arguments",     "",           "contains spaces",
                                             "quote\"inside", "trailing\\", "slash\\\"quote"};
    output = process::run(fixture, arguments, directory, "");
    CHECK(output.started && !output.error);
    CHECK(json::parse(output.stdout_text) ==
          json(std::vector<std::string>(arguments.begin() + 1, arguments.end())));
#if defined(_WIN32)
    auto before = handle_count();
    CHECK(before.value && !before.error);
#else
    const auto before = std::distance(std::filesystem::directory_iterator("/proc/self/fd"),
                                      std::filesystem::directory_iterator());
#endif
    for (int index = 0; index < 25; ++index)
    {
        auto failed = process::run(directory / "missing-tool-runtime-fixture", {}, directory, "");
        CHECK(failed.error && !failed.started);
    }
#if defined(_WIN32)
    auto after = handle_count();
    CHECK(after.value && !after.error);
    CHECK(after.value == before.value);
#else
    const auto after = std::distance(std::filesystem::directory_iterator("/proc/self/fd"),
                                     std::filesystem::directory_iterator());
    CHECK(after == before);
#endif
    return true;
}
} // namespace

int main(int argc, char** argv)
{
    if (argc != 2)
        return 1;
    try
    {
        int failed = 0;
        for (auto test : {schema_round_trip, legacy_adapter_preserves_payload,
                          diagnostics_preserve_original_failure, worker_and_native_forward_errors,
                          independent_errors_survive_results, zero_error_is_success_only_when_ok_true,
                          native_command_prefix_and_batch, terminal_prepare_is_pure_and_validated})
        {
            if (!test())
                ++failed;
        }
        const auto fixture = std::filesystem::u8path(argv[1]);
        if (!process_failures_are_structured(fixture))
            ++failed;
        if (!process_io_and_cleanup(fixture))
            ++failed;
        if (failed == 0)
            std::cout << "10 error, adapter, and process regression groups passed\n";
        return failed == 0 ? 0 : 1;
    }
    catch (...)
    {
        std::cerr << json(current_exception_error("test")).dump() << '\n';
        return 1;
    }
}
