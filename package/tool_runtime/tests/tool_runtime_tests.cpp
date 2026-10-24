#include "error/error.h"
#include "platform/platform.h"
#include "process/process.h"
#include "runtime/response.h"
#include "runtime/runtime.h"
#include "runtime/terminal.h"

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

#define CHECK(expression) do { if (!(expression)) { std::cerr << __func__ << ":" << __LINE__ << ": " << #expression << '\n'; return false; } } while (false)

namespace
{
    const json original_error = {
        {"source", "provider"}, {"operation", "request"}, {"type", "http_error"},
        {"message", "Rate limited"},
        {"data", json::array({{{"status_code", 429}, {"body", {{"retry", 10}}}}, nullptr, true, 17, "payload", json::array({1, "two"})})},
        {"causes", json::array({{
            {"source", "transport"}, {"operation", "send"}, {"type", "system_error"},
            {"message", "Connection reset"}, {"data", json::array({{{"code", 104}, {"api", "recv"}, {"path", "socket"}}})},
            {"causes", json::array()}
        }})}
    };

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
        if (error.type == type) return true;
        for (const auto& cause : error.causes) if (has_error_type(cause, type)) return true;
        return false;
    }

    json call(std::string_view name)
    {
        return {{"id", "test_call"}, {"type", "function"},
            {"function", {{"name", name}, {"arguments", "{}"}}}};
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
        json legacy = {{"code", "native_failure"}, {"message", "Cannot read"}, {"path", "file.txt"},
            {"stack", "original stack"}, {"body", {{"detail", 7}}}, {"cause", original_error}};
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
        CHECK(bytes.error && has_payload(*bytes.error, "input", {{"encoding", "bytes"}, {"bytes", json::array({255})}}));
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
        view.stdout_text = json{{"ok", false}, {"error", {{"message", "Failure"}, {"code", 5}, {"api", "worker_api"}}}}.dump();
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
        view.stdout_text = json{{"ok", true}, {"result", {{"content", "{}"}}}, {"readFiles", json::array({3})}}.dump();
        worker = normalize_tool(call("read"), view);
        CHECK(worker.error && worker.error->operation == "merge_read_files");
        CHECK(has_payload(*worker.error, "path", "readFiles[0]"));
        view.stdout_text = json{{"ok", true}, {"result", {{"content", json{{"error", original_error}}.dump()}}},
            {"readFiles", json::array({3})}}.dump();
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
        auto payload = normalize_result_payload(json{
            {"ok", false}, {"results", json::array({
                {{"ok", false}, {"error", original_error}}, {{"ok", false}, {"error", other}}
            })}}, "native", "invoke");
        CHECK(payload.error && payload.error->causes.size() == 2);
        CHECK(json(payload.error->causes[0]) == original_error);
        CHECK(json(payload.error->causes[1]) == other);
        payload = normalize_result_payload(json{
            {"ok", false}, {"error", original_error},
            {"results", json::array({{{"ok", false}, {"error", other}}})}
        }, "native", "invoke");
        CHECK(payload.error && payload.error->causes.size() == 2);
        payload = normalize_result_payload(json{
            {"results", json::array({{{"error", original_error}}, {{"error", original_error}}})}
        }, "native", "invoke");
        CHECK(payload.error && payload.error->causes.size() == 2);
        CHECK(json(payload.error->causes[0]) == original_error);
        CHECK(json(payload.error->causes[1]) == original_error);
        const json completed = {{"ok", true}, {"value", {{"updated", 1}}}};
        payload = normalize_result_payload(json{
            {"ok", false}, {"diagnostic", {{"remaining", 1}}},
            {"results", json::array({completed, {{"error", original_error}}})}
        }, "native", "invoke");
        CHECK(payload.error && payload.error->causes.size() == 1);
        CHECK(json(payload.error->causes[0]) == original_error);
        CHECK(has_payload(*payload.error, "diagnostic", {{"remaining", 1}}));
        CHECK(has_payload(*payload.error, "successful_results", json::array({{{"index", 0}, {"result", completed}}})));
        CHECK(has_payload(*payload.error, "failed_result_indexes", json::array({1})));
        return true;
    }

    bool zero_error_is_success_only_when_ok_true()
    {
        auto payload = normalize_result_payload(json{
            {"ok", true},
            {"results", json::array({{
                {"ok", true}, {"error", static_cast<std::uint32_t>(0)}, {"note", "none"}
            }})}
        }, "edit_file", "invoke");
        CHECK(payload.value && !payload.error);

        payload = normalize_result_payload(json{
            {"ok", false}, {"error", 0}
        }, "edit_file", "invoke");
        CHECK(payload.error);
        CHECK(payload.error->type == "tool_error");

        payload = normalize_result_payload(json{
            {"error", 0}
        }, "edit_file", "invoke");
        CHECK(payload.error);
        CHECK(payload.error->type == "tool_error");
        return true;
    }

    bool native_command_prefix_and_batch()
    {
        runtime_requirements requirements;
        requirements.native_tools.emplace("Shell", executable_command{
            "homegrowth_harness.exe", {"--", "shell_tool", "--toolcall-stdin", "--toolcall-stdin"}});
        auto shell = call("Shell");
        shell["function"]["arguments"] = json::array({
            {{"command", "echo one"}}, {{"command", "echo two"}}});
        auto shell_plan = dispatch_tool(shell, requirements);
        CHECK(shell_plan.value && !shell_plan.error);
        CHECK(shell_plan.value->executable == std::filesystem::path("homegrowth_harness.exe"));
        CHECK(shell_plan.value->arguments == std::vector<std::string>({"--", "shell_tool", "--toolcall-stdin"}));
        const auto input = json::parse(shell_plan.value->stdin_data);
        CHECK(input.at("version") == 1 && input.at("call_id") == "test_call");
        CHECK(input.at("tool") == "Shell");
        CHECK(input.at("arguments").at("requests") == json::array({
            {{"command", "echo one"}}, {{"command", "echo two"}}}));

        requirements.native_tools.emplace("edit_file", executable_command{
            "edit_file.exe", {}});
        auto edit_call = call("edit_file");
        const json edits = json::array({
            {{"path", "same.txt"}, {"old_content", "a"}, {"new_content", "b"}},
            {{"path", "same.txt"}, {"old_content", "b"}, {"new_content", "c"}},
            {{"path", "other.txt"}, {"old_content", "x"}, {"new_content", "y"}}
        });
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
        for (const auto* name : {"TerminalRun", "TerminalWrite", "TerminalManager",
                                  "TerminalStatus", "TerminalList", "TerminalKill"})
            CHECK(is_terminal_tool(name));
        CHECK(!is_terminal_tool("TerminalResize"));
        CHECK(!is_terminal_tool("TerminalFake"));
        auto terminal_list = terminal_arguments("TerminalList", json::object());
        CHECK(terminal_list.value && !terminal_list.error && terminal_list.value->at("action") == "list");
        auto terminal_list_plan = prepare_terminal_open(*terminal_list.value, workspace);
        CHECK(terminal_list_plan.value && !terminal_list_plan.error
            && terminal_list_plan.value->at("operation") == "terminal_list");
        CHECK(!terminal_list_plan.value->contains("terminalId"));
        auto foreign_scope = terminal_arguments("TerminalList", {{"conversationId", "another-conversation"}});
        CHECK(foreign_scope.value && !foreign_scope.error);
        auto rejected_scope = prepare_terminal_open(*foreign_scope.value, workspace);
        CHECK(rejected_scope.error && !rejected_scope.value
            && rejected_scope.error->type == "validation_error");
        const auto split_run = terminal_arguments("TerminalRun", {{"command", "echo READY"}});
        CHECK(split_run.value && !split_run.error && split_run.value->at("action") == "run");
        CHECK(!split_run.value->contains("stopBefore"));
        const auto split_run_plan = prepare_terminal_open(*split_run.value, workspace);
        CHECK(split_run_plan.value && !split_run_plan.error);
        CHECK(!split_run_plan.value->contains("stopBefore"));
        CHECK(!split_run_plan.value->contains("yield_time_ms"));
        CHECK(split_run_plan.value->at("pty") == true);
        auto pipe_run = terminal_arguments("TerminalRun", {
            {"command", "echo PIPE_READY"}, {"pty", false}});
        CHECK(pipe_run.value && !pipe_run.error);
        auto pipe_plan = prepare_terminal_open(*pipe_run.value, workspace);
        CHECK(pipe_plan.value && !pipe_plan.error && pipe_plan.value->at("pty") == false);
        for (const auto& invalid_pty : {json(1), json("false"), json(nullptr)}) {
            auto bad = prepare_terminal_open({
                {"action", "run"}, {"command", "echo BAD"}, {"pty", invalid_pty}
            }, workspace);
            CHECK(bad.error && bad.error->type == "validation_error");
        }
        auto write_with_pty = prepare_terminal_open({
            {"action", "write"}, {"terminalId", "t-0123456789abcdef_p1234"},
            {"command", "echo BAD"}, {"pty", false}
        }, workspace);
        CHECK(write_with_pty.error && write_with_pty.error->type == "validation_error");
        auto delayed_run = terminal_arguments("TerminalRun", {
            {"command", "echo READY"}, {"yield_time_ms", 300}});
        CHECK(delayed_run.value && !delayed_run.error);
        const auto delayed_run_plan = prepare_terminal_open(*delayed_run.value, workspace);
        CHECK(delayed_run_plan.value && delayed_run_plan.value->at("yield_time_ms") == 300);
        const auto max_run_plan = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"yield_time_ms", 300000}
        }, workspace);
        CHECK(max_run_plan.value && max_run_plan.value->at("yield_time_ms") == 300000);
        for (const auto* action : {"run", "write"}) {
            auto legacy = prepare_terminal_open({
                {"action", action}, {"command", "echo READY"},
                {"terminalId", "t-0123456789abcdef_p1234"},
                {"resume_after_ms", 300}
            }, workspace);
            CHECK(legacy.error && legacy.error->type == "validation_error");
        }
        for (const auto& invalid_delay : {json(-1), json(300001), json(1.5),
                json("300"), json(nullptr), json(true)}) {
            auto invalid_run = prepare_terminal_open({
                {"action", "run"}, {"command", "echo READY"}, {"yield_time_ms", invalid_delay}
            }, workspace);
            CHECK(invalid_run.error && invalid_run.error->type == "validation_error");
            auto invalid_write = prepare_terminal_open({
                {"action", "write"}, {"terminalId", "t-0123456789abcdef_p1234"},
                {"command", "echo NEXT"}, {"yield_time_ms", invalid_delay}
            }, workspace);
            CHECK(invalid_write.error && invalid_write.error->type == "validation_error");
        }
        const auto improper_split_run = terminal_arguments("TerminalRun", {
            {"action", "run"}, {"command", "echo READY"}});
        CHECK(improper_split_run.error && !improper_split_run.value);

        auto prepared = prepare_terminal_open({
            {"action", "run"}, {"shell", "auto"}, {"command", "echo READY"}
        }, workspace);
        CHECK(prepared.value && !prepared.error);
        CHECK(prepared.value->at("operation") == "terminal_run");
        CHECK(prepared.value->at("command") == "echo READY");
        CHECK(!prepared.value->at("executable").get<std::string>().empty());
        CHECK(prepared.value->at("arguments").is_array());
#ifdef _WIN32
        CHECK(prepared.value->at("shell") == "pwsh" || prepared.value->at("shell") == "powershell"
            || prepared.value->at("shell") == "cmd");
#else
        CHECK(prepared.value->at("shell") == "bash" || prepared.value->at("shell") == "sh");
#endif
        CHECK(prepared.value->at("working_directory") == path_text(workspace));
        CHECK(prepared.value->at("columns") == 120);
        CHECK(prepared.value->at("rows") == 30);
        CHECK(!prepared.value->contains("stopBefore"));

        // stopBefore only controls an existing terminal. A first command
        // started with run must neither inherit the write default nor accept
        // a model-supplied stopBefore argument.
        auto misplaced_run_stop = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"stopBefore", true}
        }, workspace);
        CHECK(misplaced_run_stop.error && !misplaced_run_stop.value);
        CHECK(misplaced_run_stop.error->type == "validation_error");

        auto custom_argv = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"shell", prepared.value->at("shell")},
            {"argv", json::array({"--custom", "hello world"})}
        }, workspace);
        CHECK(custom_argv.value && !custom_argv.error);
        CHECK(custom_argv.value->at("arguments") == json::array({"--custom", "hello world"}));
        auto empty_argv = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"argv", json::array()}
        }, workspace);
        CHECK(empty_argv.value && !empty_argv.error);
        CHECK(empty_argv.value->at("arguments") == json::array());

        const std::string terminal_id = "t-0123456789abcdef_p1234";
        for (const auto& [name, action] : std::vector<std::pair<std::string, std::string>>{
            {"TerminalWrite", "write"}, {"TerminalManager", "manager"},
            {"TerminalStatus", "status"},
            {"TerminalKill", "kill"}})
        {
            auto mapped = terminal_arguments(name, {{"terminalId", terminal_id}});
            CHECK(mapped.value && !mapped.error && mapped.value->at("action") == action);
        }
        const auto mapped_write = terminal_arguments("TerminalWrite", {
            {"terminalId", terminal_id}, {"command", "echo READY"}});
        CHECK(mapped_write.value && !mapped_write.error);
        const auto mapped_write_plan = prepare_terminal_open(*mapped_write.value, workspace);
        CHECK(mapped_write_plan.value && !mapped_write_plan.error);
        CHECK(mapped_write_plan.value->at("stopBefore") == true);
        auto delayed_write = terminal_arguments("TerminalWrite", {
            {"terminalId", terminal_id}, {"command", "echo READY"}, {"yield_time_ms", 500}});
        CHECK(delayed_write.value && !delayed_write.error);
        const auto delayed_write_plan = prepare_terminal_open(*delayed_write.value, workspace);
        CHECK(delayed_write_plan.value && delayed_write_plan.value->at("yield_time_ms") == 500);
        const auto max_write_plan = prepare_terminal_open({
            {"action", "write"}, {"terminalId", terminal_id},
            {"command", "echo READY"}, {"yield_time_ms", 300000}
        }, workspace);
        CHECK(max_write_plan.value && max_write_plan.value->at("yield_time_ms") == 300000);
        auto batch_write_plan = prepare_terminal_open({
            {"action", "write"}, {"terminalId", terminal_id},
            {"commands", json::array({"echo FIRST", "echo SECOND"})},
            {"stopBefore", false}, {"yield_time_ms", 220}
        }, workspace);
        CHECK(batch_write_plan.value && !batch_write_plan.error);
        CHECK(batch_write_plan.value->at("commands") == json::array({"echo FIRST", "echo SECOND"}));
        CHECK(batch_write_plan.value->at("yield_time_ms") == 220);
        CHECK(batch_write_plan.value->at("stopBefore") == false);
        CHECK(!batch_write_plan.value->contains("command"));
        for (const auto& commands : {json::array(), json::array({""}),
                json::array({3}), json::array({"ok", nullptr})}) {
            auto invalid_batch = prepare_terminal_open({{"action", "write"},
                {"terminalId", terminal_id}, {"commands", commands}}, workspace);
            CHECK(invalid_batch.error && !invalid_batch.value);
        }
        auto both = prepare_terminal_open({{"action", "write"}, {"terminalId", terminal_id},
            {"command", "echo ONE"}, {"commands", json::array({"echo TWO"})}}, workspace);
        CHECK(both.error && !both.value);
        auto neither = prepare_terminal_open({{"action", "write"}, {"terminalId", terminal_id}}, workspace);
        CHECK(neither.error && !neither.value);
        auto manager = prepare_terminal_open({
            {"action", "manager"}, {"terminalId", terminal_id}
        }, workspace);
        CHECK(manager.value && !manager.error);
        CHECK(manager.value->at("operation") == "terminal_manager");
        auto invalid_manager = prepare_terminal_open({
            {"action", "manager"}, {"terminalId", terminal_id}, {"limit", 1024}
        }, workspace);
        CHECK(invalid_manager.error && invalid_manager.error->type == "validation_error");
        auto removed_read = prepare_terminal_open({
            {"action", "read"}, {"terminalId", terminal_id}, {"limit", 0}
        }, workspace);
        CHECK(removed_read.error && removed_read.error->type == "validation_error");
        auto send = prepare_terminal_open({
            {"action", "write"}, {"terminalId", terminal_id}, {"command", "echo READY"}
        }, workspace);
        CHECK(send.value && !send.error && send.value->at("command") == "echo READY");
        CHECK(send.value->at("stopBefore") == true);
        auto continue_without_stop = prepare_terminal_open({
            {"action", "write"}, {"terminalId", terminal_id}, {"command", "echo NEXT"}, {"stopBefore", false}
        }, workspace);
        CHECK(continue_without_stop.value && !continue_without_stop.error
            && continue_without_stop.value->at("stopBefore") == false);
        auto stop = prepare_terminal_open({
            {"action", "write"}, {"terminalId", terminal_id}, {"command", "echo NEXT"}, {"stopBefore", true}
        }, workspace);
        CHECK(stop.value && !stop.error && stop.value->at("stopBefore") == true);
        auto bad_stop = prepare_terminal_open({
            {"action", "write"}, {"terminalId", terminal_id}, {"command", "echo NEXT"}, {"stopBefore", "true"}
        }, workspace);
        CHECK(bad_stop.error && !bad_stop.value);
        auto misplaced_stop = prepare_terminal_open({
            {"action", "status"}, {"terminalId", terminal_id}, {"stopBefore", true}
        }, workspace);
        CHECK(misplaced_stop.error && !misplaced_stop.value);
        auto kill = prepare_terminal_open({{"action", "kill"}, {"terminalId", terminal_id}}, workspace);
        CHECK(kill.value && !kill.error && kill.value->at("action") == "kill");
        auto old_interrupt = prepare_terminal_open({{"action", "interrupt"}, {"terminalId", terminal_id}}, workspace);
        CHECK(old_interrupt.error && !old_interrupt.value);
        // SESSION_V2_TERMINAL_NOTE(2026-10-12): TerminalClose is now a
        // first-class cooperative action. Keep this test aligned with the
        // Session V2 registry; only legacy "interrupt" stays unsupported.
        auto close = prepare_terminal_open({{"action", "close"}, {"terminalId", terminal_id}}, workspace);
        CHECK(close.value && !close.error && close.value->at("action") == "close");
        CHECK(!send.value->contains("enter") && !send.value->contains("ctrlC"));
        for (const char* option : {"ctrlC", "enter", "text"})
        {
            auto invalid_option = prepare_terminal_open({
                {"action", "write"}, {"terminalId", terminal_id}, {"command", "echo READY"},
                {option, "yes"}
            }, workspace);
            CHECK(invalid_option.error && invalid_option.error->type == "validation_error");
        }
        auto option_on_other_action = prepare_terminal_open({
            {"action", "status"}, {"terminalId", terminal_id}, {"enter", true}
        }, workspace);
        CHECK(option_on_other_action.error && !option_on_other_action.value);
        auto no_deadline = prepare_terminal_open({
            {"action", "status"}, {"terminalId", terminal_id}
        }, workspace);
        CHECK(no_deadline.value && !no_deadline.value->contains("timeout"));

        auto invalid_action = prepare_terminal_open({{"action", "stop"}}, workspace);
        CHECK(invalid_action.error && !invalid_action.value);
        CHECK(invalid_action.error->type == "validation_error");

        auto invalid_argument = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"executable", "bin/worker"}
        }, workspace);
        CHECK(invalid_argument.error && !invalid_argument.value);
        auto bypass = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"arguments", {"--serve"}}
        }, workspace);
        CHECK(bypass.error && !bypass.value);
        auto invalid_argv = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"argv", "--serve"}
        }, workspace);
        CHECK(invalid_argv.error && !invalid_argv.value);
        auto invalid_argv_element = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"argv", json::array({1})}
        }, workspace);
        CHECK(invalid_argv_element.error && !invalid_argv_element.value);
        auto nul_argv = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"argv", json::array({std::string("a\0b", 3)})}
        }, workspace);
        CHECK(nul_argv.error && !nul_argv.value);
        auto invalid_shell = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"}, {"shell", "arbitrary-executable"}
        }, workspace);
        CHECK(invalid_shell.error && !invalid_shell.value);

        auto invalid_directory = prepare_terminal_open({
            {"action", "run"}, {"command", "echo READY"},
            {"workdir", "nonexistent-directory-72639"}
        }, workspace);
        CHECK(invalid_directory.error && !invalid_directory.value);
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
        CHECK(has_payload(*invalid_directory.error, "working_directory", path_text(directory / "missing-directory")));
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
        const auto bounded = process::run(fixture, {"streams"}, directory, input,
            std::chrono::milliseconds::zero(), 2048);
        CHECK(bounded.started && !bounded.error && bounded.exit_code == 0);
        CHECK(bounded.stdout_truncated && bounded.stderr_truncated);
        CHECK(bounded.stdout_text == std::string(2048, 'x'));
        CHECK(bounded.stderr_text == std::string(2048, 'x'));
        const auto timed = process::run(fixture, {"sleep"}, directory, "",
            std::chrono::milliseconds(150));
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
        const std::vector<std::string> arguments{"arguments", "", "contains spaces", "quote\"inside", "trailing\\", "slash\\\"quote"};
        output = process::run(fixture, arguments, directory, "");
        CHECK(output.started && !output.error);
        CHECK(json::parse(output.stdout_text) == json(std::vector<std::string>(arguments.begin() + 1, arguments.end())));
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
}

int main(int argc, char** argv)
{
    if (argc != 2)
        return 1;
    try
    {
        int failed = 0;
        for (auto test : {schema_round_trip, legacy_adapter_preserves_payload, diagnostics_preserve_original_failure,
                worker_and_native_forward_errors, independent_errors_survive_results,
                zero_error_is_success_only_when_ok_true, native_command_prefix_and_batch,
                terminal_prepare_is_pure_and_validated})
        {
            if (!test())
                ++failed;
        }
        const auto fixture = std::filesystem::u8path(argv[1]);
        if (!process_failures_are_structured(fixture)) ++failed;
        if (!process_io_and_cleanup(fixture)) ++failed;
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
