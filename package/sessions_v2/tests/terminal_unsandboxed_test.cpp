#include "event_port_fixture.h"
#include <tool/terminal/unsandboxed_request.h>
#include <tool/terminal/registry.h>
#include <error/error.shared_leaf.h>
#include "command.h"
#include <account_sandbox>
#include <Windows.h>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <iostream>
#include <fstream>
#include <mutex>
#include <condition_variable>

namespace
{
using json = nlohmann::json;
namespace fs = std::filesystem;

json call(const std::string& name, const json& arguments)
{
    return {{"id", "tool-call"}, {"function", {{"name", name}, {"arguments", arguments.dump()}}}};
}

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
} // namespace

int wmain(int argc, wchar_t** argv)
{
    if (argc == 3 && std::wstring_view(argv[1]) == L"--write")
    {
        std::ofstream file(std::filesystem::path(argv[2]), std::ios::binary);
        file << "UNSANDBOXED";
        return file.good() ? 0 : 2;
    }
    using sessions_v2::detail::terminal_unsandboxed_request;
    try
    {
        const json grant{{"turn_id", 12}, {"tool_index", 4}, {"child_indices", json::array({0, 3})}};
        const auto decoded = sessions_v2_runtime::decode_command(json::to_cbor(json::array({7, 23, grant})));
        require(decoded.opcode == sessions_v2_runtime::CommandOpcode::grant_terminal_unsandboxed &&
                    decoded.payload == grant,
                "Trusted grant opcode 23 was not decoded");
        for (const auto& bad : std::vector<json>{
                 json{{"turn_id", 0}, {"tool_index", 4}, {"child_indices", json::array()}},
                 json{{"turn_id", 12}, {"tool_index", 4}, {"child_indices", json::array({0, 0})}},
                 json{{"turn_id", 12}, {"tool_index", "4"}, {"child_indices", json::array()}},
                 json{{"turn_id", 12},
                      {"tool_index", 4},
                      {"child_indices", json::array()},
                      {"sandbox", false}}})
        {
            bool rejected = false;
            try
            {
                (void)sessions_v2_runtime::decode_command(json::to_cbor(json::array({7, 23, bad})));
            }
            catch (const std::invalid_argument&)
            {
                rejected = true;
            }
            require(rejected, "Malformed trusted grant frame escaped validation");
        }
        const auto safe =
            terminal_unsandboxed_request(call("TerminalRun", {{"commands", json::array({"echo safe"})}}));
        require(!safe.requested, "Omitted sandbox must default to true");
        const auto direct = terminal_unsandboxed_request(
            call("TerminalRun", {{"sandbox", false}, {"commands", json::array({"echo approved"})}}));
        require(direct.requested && direct.direct && direct.child_indices.empty(),
                "Direct sandbox:false was not detected");
        require(!terminal_unsandboxed_request(call("TerminalRun", {{"sandbox", "false"}})).requested,
                "Wrong sandbox type cannot be treated as an approval request");
        const auto nested = terminal_unsandboxed_request(
            call("Execute",
                 {{"calls",
                   json::array({{{"id", "a"}, {"tool", "TerminalRun"}, {"data", {{"sandbox", false}}}},
                                {{"id", "b"}, {"tool", "read"}, {"data", json::object()}},
                                {{"id", "c"}, {"tool", "TerminalRun"}, {"data", {{"sandbox", true}}}},
                                {{"id", "d"}, {"tool", "TerminalRun"}, {"data", {{"sandbox", false}}}}})}}));
        require(nested.requested && !nested.direct && nested.child_indices == std::set<std::uint64_t>{0, 3},
                "Nested approval indices did not bind to raw Execute positions");

        sessions_v2::detail::RuntimeRequirements runtime;
        sessions_v2::detail::TerminalRegistry registry(test_event_port(), {}, runtime, 1000);
        const json plan{
            {"operation", "terminal_run"}, {"sandbox", false}, {"commands", json::array({"echo denied"})}};
        bool denied = false;
        try
        {
            (void)registry.execute(plan);
        }
        catch (const sessions_v2::ErrorException& e)
        {
            denied = e.error().type == "permission_denied";
        }
        require(denied, "Native registry launched sandbox:false without a trusted grant");
        bool wrong_type = false;
        try
        {
            auto invalid = plan;
            invalid["sandbox"] = "false";
            (void)registry.execute(invalid);
        }
        catch (const sessions_v2::ErrorException& e)
        {
            wrong_type = e.error().type == "validation_error";
        }
        require(wrong_type, "Native registry accepted a nonboolean sandbox choice");

        const auto base =
            fs::temp_directory_path() / ("hh-terminal-unsandboxed-" + std::to_string(GetCurrentProcessId()));
        struct Cleanup
        {
            fs::path path;
            ~Cleanup()
            {
                std::error_code ec;
                fs::remove_all(path, ec);
            }
        } cleanup{base};
        const auto workspace = base / "workspace";
        const auto outside = base / "outside";
        fs::create_directories(workspace);
        fs::create_directories(outside);
        wchar_t image[MAX_PATH]{};
        const auto length = GetModuleFileNameW(nullptr, image, MAX_PATH);
        require(length && length < MAX_PATH, "Cannot locate test process image");
        const fs::path executable = fs::canonical(fs::path(image));
        const auto make_request = [&](const fs::path& target, bool pty)
        {
            account_sandbox::native_request request;
            request.workspace = workspace;
            request.working_directory = workspace;
            request.executable = executable;
            request.arguments = {L"--write", target.wstring()};
            request.read_only_paths = {executable.parent_path()};
            if (pty)
            {
                request.terminal_launcher = fs::path(HH_UNSANDBOXED_TERMINAL_LAUNCHER);
                request.timeout_ms = MAXDWORD;
                request.terminal.emplace();
                request.terminal->size = {80, 25};
                // Keep the ConPTY input half open until process completion,
                // as the native PTY owner does in its normal streaming mode.
                request.stdin_source = {
                    nullptr, [](void*, std::stop_token stop)
                    {
                        std::mutex mutex;
                        std::unique_lock lock(mutex);
                        std::condition_variable_any changed;
                        changed.wait(lock, stop, [] { return false; });
                        return account_sandbox::Result<std::optional<std::string>>::success({});
                    }};
            }
            else
            {
                request.timeout_ms = 10000;
            }
            return request;
        };
        const auto denied_path = outside / "sandbox-denied.txt";
        const auto restricted = account_sandbox::run_native(make_request(denied_path, false));
        (void)restricted;
        require(!fs::exists(denied_path), "Sandboxed command wrote outside workspace");

        const auto pipe_path = outside / "unrestricted-pipe.txt";
        const auto pipe = account_sandbox::run_unsandboxed(make_request(pipe_path, false));
        if (!pipe.started || pipe.exit_code != 0 || pipe.error || !fs::exists(pipe_path))
            std::cerr << "Pipe details: "
                      << json{{"started", pipe.started},
                              {"exit_code", pipe.exit_code},
                              {"message", pipe.message},
                              {"error", pipe.error ? json(*pipe.error) : json(nullptr)},
                              {"file", fs::exists(pipe_path)}}
                             .dump(2)
                      << '\n';
        require(pipe.started && pipe.exit_code == 0 && !pipe.error && fs::exists(pipe_path),
                "Unrestricted pipe did not run outside PSEC");

        const auto pty_path = outside / "unrestricted-pty.txt";
        const auto pty = account_sandbox::run_unsandboxed(make_request(pty_path, true));
        if (!pty.started || pty.exit_code != 0 || pty.error || !fs::exists(pty_path))
            std::cerr << "PTY details: "
                      << json{{"started", pty.started},
                              {"exit_code", pty.exit_code},
                              {"message", pty.message},
                              {"error", pty.error ? json(*pty.error) : json(nullptr)},
                              {"file", fs::exists(pty_path)}}
                             .dump(2)
                      << '\n';
        require(pty.started && pty.exit_code == 0 && !pty.error && fs::exists(pty_path),
                "Unrestricted ConPTY child did not run outside PSEC");
        std::cout << "Native grant validation and real unrestricted pipe/ConPTY PASS\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "Terminal unsandboxed regression: " << e.what() << '\n';
        return 1;
    }
}
