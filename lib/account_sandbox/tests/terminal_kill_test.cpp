#include <account_sandbox>
#include <Windows.h>
#include <TlHelp32.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <iostream>
#include <mutex>
#include <system_error>
#include <thread>

namespace
{
    struct State
    {
        std::mutex mutex;
        DWORD child_pid = 0;
        DWORD actual_child_pid = 0;
        bool uses_launcher = false;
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
        wchar_t system[MAX_PATH]{};
        const DWORD length = GetSystemDirectoryW(system, MAX_PATH);
        if (!length || length >= MAX_PATH)
            throw std::system_error(GetLastError(), std::system_category(), "GetSystemDirectoryW");
        const fs::path executable = fs::path(system) / "cmd.exe";

        State state;
        state.uses_launcher = argc == 2;
        account_sandbox::request request;
        request.workspace = workspace;
        request.executable = executable;
        // An interactive cmd stays alive until its PTY is terminated, without
        // dependence on a freshly built test image starting inside PSEC.
        request.arguments = {L"/D", L"/Q"};
        request.read_only_paths = {executable.root_path()};
        request.timeout_ms = MAXDWORD;
        // Exercise the exact launcher image selected in runtimev2.toml.
        if (argc == 2) request.terminal_launcher = fs::absolute(fs::u8path(argv[1]));
        request.terminal.emplace();
        request.terminal->size = {80, 25};
        // An interactive shell exits immediately when the parent closes its
        // stdin pipe. Hold it open until the owned Job is killed.
        request.stdin_source = {&state, [](void*, std::stop_token stop) {
            std::mutex mutex;
            std::unique_lock lock(mutex);
            std::condition_variable_any wake;
            wake.wait(lock, stop, [] { return false; });
            return account_sandbox::Result<std::optional<std::string>>::success({});
        }};
        request.terminal->started = {&state, [](void* raw, std::uint32_t pid) {
            auto& value = *static_cast<State*>(raw);
            { std::lock_guard lock(value.mutex); value.child_pid = pid;
              value.started_at = std::chrono::steady_clock::now(); }
            return account_sandbox::Result<void>::success();
        }};
        request.terminal->control_source = {&state, [](void* raw, std::stop_token) {
            auto& value = *static_cast<State*>(raw);
            {
                std::lock_guard lock(value.mutex);
                if (value.instruction_sent)
                    return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success({});
                value.instruction_sent = true;
            }
            // Do not accidentally test killing just the launcher before the
            // sandboxed PSEC child exists. Determine its PID independently.
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
            DWORD child_pid = value.uses_launcher ? 0 : value.child_pid;
            while (!child_pid && std::chrono::steady_clock::now() < deadline) {
                HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
                if (snapshot == INVALID_HANDLE_VALUE) break;
                PROCESSENTRY32W process{}; process.dwSize = sizeof(process);
                if (Process32FirstW(snapshot, &process)) do {
                    if (process.th32ParentProcessID == value.child_pid &&
                        _wcsicmp(process.szExeFile, L"cmd.exe") == 0) {
                        child_pid = process.th32ProcessID;
                        break;
                    }
                } while (Process32NextW(snapshot, &process));
                CloseHandle(snapshot);
                if (!child_pid) std::this_thread::sleep_for(std::chrono::milliseconds(10));
            }
            if (!child_pid) return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::failure(
                account_sandbox::Error{"account_sandbox", "kill_fixture", "timeout",
                    "PSEC child PID was not found before kill", {}, {}});
            { std::lock_guard lock(value.mutex); value.actual_child_pid = child_pid; }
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

        const auto result = argc == 2 ? account_sandbox::run_native(request)
            : account_sandbox::testing::native_terminal_probe(request);
        const auto already_exited = [](DWORD pid) {
            if (!pid) return false;
            HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
            if (!process) return GetLastError() == ERROR_INVALID_PARAMETER;
            const auto waited = WaitForSingleObject(process, 2000);
            CloseHandle(process);
            return waited == WAIT_OBJECT_0;
        };
        std::lock_guard lock(state.mutex);
        const bool passed = state.child_pid != 0 && state.instruction_sent
            && state.acknowledged && !state.acknowledgement_error
            && result.started && result.exit_code != 0 && !result.error
            && result.terminated_by_request
            && already_exited(state.child_pid) && already_exited(state.actual_child_pid);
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
                    {"terminated_by_request", result.terminated_by_request},
                    {"reported_pid", state.child_pid},
                    {"actual_child_pid", state.actual_child_pid},
                    {"reported_pid_exited", already_exited(state.child_pid)},
                    {"actual_child_exited", already_exited(state.actual_child_pid)},
                    {"ack_after_start_ms", state.acknowledged && state.child_pid
                        ? std::chrono::duration_cast<std::chrono::milliseconds>(
                            state.acknowledged_at - state.started_at).count() : -1}}.dump() << '\n';
            return 1;
        }
        std::cout << "PTY Job Object termination and native control acknowledgement PASS"
                  << " reported_pid=" << state.child_pid << " child_pid=" << state.actual_child_pid << '\n';
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
