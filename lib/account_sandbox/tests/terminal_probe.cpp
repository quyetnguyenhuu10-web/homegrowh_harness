#include <account_sandbox>
#include <Windows.h>
#include <condition_variable>
#include <fstream>
#include <iostream>
#include <mutex>
struct input_state
{
    std::mutex mutex;
    std::condition_variable wake;
    bool ready = false, resized = false, sent = false;
    std::uint32_t pid = 0;
    std::string commands;
    std::optional<account_sandbox::Error> resize_error;
};
int main(int argc, char** argv)
{
    namespace fs = std::filesystem;
    const auto parent = fs::current_path();
    const auto work = parent / ("hh_native_pty_" + std::to_string(GetCurrentProcessId()));
    const auto outside = parent / (work.filename().string() + "_outside.txt");
    const auto granted = parent / (work.filename().string() + "_granted");
    struct cleanup {
        fs::path work, outside, granted;
        ~cleanup() { std::error_code code; fs::remove_all(work, code);
            fs::remove(outside, code); fs::remove_all(granted, code); }
    } owned{work, outside, granted};
    try {
        fs::create_directory(work);
        if (argc == 2) fs::create_directory(granted);
        wchar_t system[MAX_PATH]{};
        if (!GetSystemDirectoryW(system, MAX_PATH)) throw std::system_error(GetLastError(), std::system_category(), "GetSystemDirectoryW");
        input_state state;
        state.commands = "echo bad>\"" + outside.string() + "\"\r"
            + (argc == 2 ? "echo APPROVED>\"" + (granted / "from_terminal.txt").string() + "\"\r" : "")
            + "echo INSIDE_OK>inside.txt\recho PSEC_PTY_OK\rexit\r";
        account_sandbox::request request;
        request.workspace = work; request.executable = fs::path(system) / "cmd.exe";
        request.arguments = {L"/D", L"/Q"};
        request.read_only_paths = {parent.root_path(), request.executable.root_path()};
        if (argc == 2) {
            const auto status = account_sandbox::grant_write(request, granted);
            if (!status) throw std::runtime_error("Native ConPTY write grant preparation failed");
        }
        request.timeout_ms = MAXDWORD;
        // Opt-in verification of the multi-call --native-terminal entrypoint.
        // Without an argument the standalone launcher path is unchanged.
        if (argc == 2) request.terminal_launcher = fs::absolute(fs::u8path(argv[1]));
        request.terminal.emplace();
        request.stdin_source = {&state, [](void* raw, std::stop_token token) {
            auto& s = *static_cast<input_state*>(raw);
            std::stop_callback notify(token, [&] { s.wake.notify_all(); });
            std::unique_lock lock(s.mutex);
            // Keep the ConPTY input endpoint open until the shell exits.
            // Sending EOF immediately after "exit" can interrupt a console
            // process before it has consumed its buffered input.
            s.wake.wait(lock, [&] { return token.stop_requested() || (s.resized && !s.sent); });
            if (token.stop_requested()) return account_sandbox::Result<std::optional<std::string>>::success({});
            s.sent = true;
            return account_sandbox::Result<std::optional<std::string>>::success(std::optional<std::string>(s.commands));
        }};
        request.terminal->started = {&state, [](void* raw, std::uint32_t pid) {
            auto& s = *static_cast<input_state*>(raw);
            { std::lock_guard lock(s.mutex); s.ready = true; s.pid = pid; } s.wake.notify_all();
            return account_sandbox::Result<void>::success();
        }};
        request.terminal->control_source = {&state, [](void* raw, std::stop_token) {
            auto& s = *static_cast<input_state*>(raw);
            std::lock_guard lock(s.mutex);
            if (s.resized) return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success({});
            return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success(
                account_sandbox::terminal_control{account_sandbox::terminal_control_kind::resize, {100, 40}});
        }};
        request.terminal->control_sink = {&state, [](void* raw, account_sandbox::Result<void>&& result) {
            auto& s = *static_cast<input_state*>(raw);
            { std::lock_guard lock(s.mutex); s.resized = true; s.resize_error = std::move(result.error); } s.wake.notify_all();
            return account_sandbox::Result<void>::success();
        }};
        const auto result = argc == 2
            ? account_sandbox::run_native(request)
            : account_sandbox::testing::native_terminal_probe(request);
        const bool ok = bool(result) && state.pid && state.resized && !state.resize_error
            && result.stdout_text.find("PSEC_PTY_OK") != std::string::npos && fs::exists(work / "inside.txt")
            && !fs::exists(outside) && (argc != 2 || fs::exists(granted / "from_terminal.txt"));
        std::cout << "NATIVE_PSEC_CONPTY=" << (ok ? "PASS" : "FAIL") << '\n';
        if (!ok) std::cout << "STDOUT=" << result.stdout_text << "\nSTDERR=" << result.stderr_text << '\n';
        if (result.error) std::cout << nlohmann::json(*result.error).dump() << '\n';
        if (state.resize_error) std::cout << nlohmann::json(*state.resize_error).dump() << '\n';
        return ok ? 0 : 1;
    } catch (const std::exception& error) { std::cout << error.what() << '\n'; return 1; }
}
