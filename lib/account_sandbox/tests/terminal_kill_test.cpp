#include <account_sandbox>
#include <Windows.h>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <mutex>
#include <system_error>

namespace
{
    struct State
    {
        std::mutex mutex;
        DWORD child_pid = 0;
        bool instruction_sent = false, acknowledged = false;
        std::chrono::steady_clock::time_point started_at{}, acknowledged_at{};
        std::optional<account_sandbox::Error> acknowledgement_error;
    };
}

int main(int argc, char** argv)
{
    if (argc == 2 && std::string_view(argv[1]) == "--owned-child")
    {
        // Even if the test's kill transport fails, the fixture self-exits.
        Sleep(18000);
        return 0;
    }

    namespace fs = std::filesystem;
    const fs::path workspace = fs::current_path() /
        ("hh_terminal_kill_fixture_" + std::to_string(GetCurrentProcessId()));
    struct Cleanup
    {
        fs::path path;
        ~Cleanup() { std::error_code ignored; fs::remove_all(path, ignored); }
    } cleanup{workspace};
    try
    {
        fs::create_directories(workspace);
        wchar_t path[32768]{};
        const DWORD length = GetModuleFileNameW(nullptr, path, 32768);
        if (!length || length >= 32768)
            throw std::system_error(GetLastError(), std::system_category(), "GetModuleFileNameW");
        const fs::path executable(std::wstring(path, length));

        State state;
        account_sandbox::request request;
        request.workspace = workspace;
        request.executable = executable;
        request.arguments = {L"--owned-child"};
        request.read_only_paths = {executable.root_path()};
        request.timeout_ms = MAXDWORD;
        request.terminal.emplace();
        request.terminal->size = {80, 25};
        request.terminal->started = {&state, [](void* raw, std::uint32_t pid) {
            auto& value = *static_cast<State*>(raw);
            { std::lock_guard lock(value.mutex); value.child_pid = pid;
              value.started_at = std::chrono::steady_clock::now(); }
            return account_sandbox::Result<void>::success();
        }};
        request.terminal->control_source = {&state, [](void* raw, std::stop_token) {
            auto& value = *static_cast<State*>(raw);
            std::lock_guard lock(value.mutex);
            if (value.instruction_sent)
                return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success({});
            value.instruction_sent = true;
            return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success(
                account_sandbox::terminal_control{account_sandbox::terminal_control_kind::kill, {0, 0}});
        }};
        request.terminal->control_sink = {&state, [](void* raw, account_sandbox::Result<void>&& status) {
            auto& value = *static_cast<State*>(raw);
            { std::lock_guard lock(value.mutex);
              value.acknowledged = true;
              value.acknowledged_at = std::chrono::steady_clock::now();
              value.acknowledgement_error = std::move(status.error); }
            return account_sandbox::Result<void>::success();
        }};

        const auto result = account_sandbox::testing::native_terminal_probe(request);
        std::lock_guard lock(state.mutex);
        const bool passed = state.child_pid != 0 && state.instruction_sent
            && state.acknowledged && !state.acknowledgement_error
            && result.started && result.exit_code != 0;
        if (!passed)
        {
            std::cerr << "Owned terminal Job Object kill probe failed: "
                << nlohmann::json{{"child_started", state.child_pid != 0},
                    {"instruction_sent", state.instruction_sent},
                    {"acknowledged", state.acknowledged},
                    {"ack_error", state.acknowledgement_error
                        ? nlohmann::json(*state.acknowledgement_error) : nlohmann::json(nullptr)},
                    {"runner_error", result.error
                        ? nlohmann::json(*result.error) : nlohmann::json(nullptr)},
                    {"exit_code", result.exit_code},
                    {"ack_after_start_ms", state.acknowledged && state.child_pid
                        ? std::chrono::duration_cast<std::chrono::milliseconds>(
                            state.acknowledged_at - state.started_at).count() : -1}}.dump() << '\n';
            return 1;
        }
        std::cout << "PTY Job Object termination and native control acknowledgement PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
