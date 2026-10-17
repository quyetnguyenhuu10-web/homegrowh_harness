#include <account_sandbox>
#include <Windows.h>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <thread>
#include "windows/process/stdio_bridge.h"
#include "windows/process/child_stdio.h"
#include "windows/process/pseudo_console.h"
#include "windows/process/startup.h"
#include "windows/process/command_line.h"
#include "windows/resource.h"
#include "windows/identity/current_token.h"
#include "windows/identity/token_user_sid.h"
#include "windows/identity/new_restriction_sid.h"
#include "windows/policy/native_policy.h"
#include "windows/policy/specification.h"
#include "windows/access/path.h"

namespace
{
    struct state
    {
        std::mutex mutex;
        std::condition_variable wake;
        std::deque<std::string> input;
        std::deque<account_sandbox::terminal_control> control;
        std::string output;
        DWORD shell_pid = 0;
        bool finished = false;
        bool input_closed = false;
        bool kill_ack = false;
        unsigned control_ack = 0;
        unsigned input_frames = 0;
        unsigned output_frames = 0;
        account_sandbox::result result;
    };

    bool contains(state& s, const std::string& value)
    {
        std::lock_guard lock(s.mutex);
        return s.output.find(value) != std::string::npos;
    }

    void send(state& s, std::string command)
    {
        std::lock_guard lock(s.mutex);
        s.input.push_back(std::move(command));
        s.wake.notify_all();
    }

    struct window_match { HWND hwnd = nullptr; DWORD pid = 0; bool visible = false; };

    BOOL CALLBACK find_window(HWND hwnd, LPARAM context)
    {
        wchar_t title[256]{};
        GetWindowTextW(hwnd, title, 256);
        if (std::wstring_view(title) == L"HH Native PSEC GUI Diagnostic")
        {
            auto& match = *reinterpret_cast<window_match*>(context);
            match.hwnd = hwnd;
            GetWindowThreadProcessId(hwnd, &match.pid);
            match.visible = IsWindowVisible(hwnd) != FALSE;
            return FALSE;
        }
        return TRUE;
    }

    template<class Predicate>
    bool until(state& s, std::chrono::milliseconds timeout, Predicate predicate)
    {
        std::unique_lock lock(s.mutex);
        return s.wake.wait_for(lock, timeout, [&] { return s.finished || predicate(s); }) && predicate(s);
    }

    // Test-only control: identical ConPTY/pipe implementation, but without
    // PSEC. This isolates the console transport from native FS enforcement.
    account_sandbox::result run_baseline(const account_sandbox::native_request& request)
    {
        namespace d = account_sandbox::detail;
        account_sandbox::result output;
        try {
            d::handle token(d::current_token());
            const auto sid = d::token_user_sid(token.get());
            d::stdio_bridge io(request, sid, sid, d::new_restriction_sid());
            auto client = std::make_unique<d::child_stdio>(io.names);
            io.start(GetCurrentProcess(), GetCurrentProcessId());
            d::pseudo_console console(client->handles[0].get(), client->handles[1].get(),
                client->handles[3].get(), request.terminal->size.columns, request.terminal->size.rows);
            d::handle job(CreateJobObjectW(nullptr, nullptr));
            if (!job) throw std::runtime_error("CreateJobObject failed");
            console.bind_job(job.get());
            STARTUPINFOW basic{};
            basic.cb = sizeof(basic);
            basic.dwFlags = STARTF_USESTDHANDLES;
            d::process_startup startup(basic, nullptr, nullptr, {}, console.get());
            auto command = d::command_line(request.executable, request.arguments);
            std::vector<wchar_t> mutable_command(command.begin(), command.end());
            mutable_command.push_back(0);
            PROCESS_INFORMATION info{};
            if (!CreateProcessW(request.executable.c_str(), mutable_command.data(), nullptr, nullptr,
                FALSE, CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                nullptr, request.workspace.c_str(), &startup.info.StartupInfo, &info))
                throw std::runtime_error("CreateProcessW(baseline) failed " + std::to_string(GetLastError()));
            d::handle process(info.hProcess), thread(info.hThread);
            output.started = true;
            // Microsoft ConPTY contract: the host closes its original stream
            // handles after child creation. The ConPTY owns its duplicates.
            client->handles[0].reset();
            client->handles[1].reset();
            if (!AssignProcessToJobObject(job.get(), process.get()))
                throw std::runtime_error("AssignProcessToJobObject(baseline) failed " + std::to_string(GetLastError()));
            if (ResumeThread(thread.get()) == DWORD(-1))
                throw std::runtime_error("ResumeThread(baseline) failed");
            console.announce(info.dwProcessId);
            WaitForSingleObject(process.get(), INFINITE);
            DWORD code = 0;
            GetExitCodeProcess(process.get(), &code);
            output.exit_code = code;
            console.finish(output);
            client.reset();
            io.finish(output, false);
            return output;
        } catch (const std::exception& exception) {
            output.error = account_sandbox::Error{"native_gui_baseline", "run", "exception", exception.what(), {}, {}};
            return output;
        }
    }
}

int main(int argc, char** argv)
{
    namespace fs = std::filesystem;
    using namespace std::chrono_literals;
    if (argc == 5 && std::string_view(argv[1]) == "--mxc-child")
    {
        try {
            // Codex-style experiment: this TRUSTED launcher inherits a real
            // ConPTY console, then spawns its untrusted PSEC child with
            // inherited standard console I/O but no PseudoConsole attribute.
            const auto workspace = fs::canonical(fs::u8path(argv[2]));
            const auto target = fs::canonical(fs::u8path(argv[3]));
            const auto script = fs::canonical(fs::u8path(argv[4]));
            namespace d = account_sandbox::detail;
            // The test owns path inspection and keeps all component anchors
            // alive through process completion, just as the Public API does.
            d::inspected_path pinned_workspace(workspace, true, d::inspection_scope::components);
            std::vector<std::unique_ptr<d::inspected_path>> pinned_grants;
            std::vector<fs::path> reads;
            for (const auto& grant : std::vector<fs::path>{L"C:\\", L"D:\\"}) {
                auto pinned = std::make_unique<d::inspected_path>(grant, true,
                    d::inspection_scope::components);
                reads.push_back(pinned->canonical);
                pinned_grants.push_back(std::move(pinned));
            }
            const auto specification = d::filesystem_specification(
                pinned_workspace.canonical, reads, account_sandbox::network_access::none);
            d::security_environment policy(specification, pinned_workspace.canonical);
            STARTUPINFOW startup{};
            startup.cb = sizeof(startup);
            account_sandbox::detail::process_startup attrs(startup, nullptr, policy.get(), {});
            const auto command = account_sandbox::detail::command_line(target, {L"-u", script.wstring()});
            std::vector<wchar_t> mutable_cmd(command.begin(), command.end());
            mutable_cmd.push_back(0);
            PROCESS_INFORMATION info{};
            if (!CreateProcessW(target.c_str(), mutable_cmd.data(), nullptr, nullptr,
                TRUE, EXTENDED_STARTUPINFO_PRESENT, nullptr, workspace.c_str(),
                &attrs.info.StartupInfo, &info)) {
                std::cout << "PSEC_CHILD_CREATE_ERROR=" << GetLastError() << '\n' << std::flush;
                return 80;
            }
            account_sandbox::detail::handle process(info.hProcess), thread(info.hThread);
            std::cout << "PSEC_CHILD_CREATED PID=" << info.dwProcessId << '\n' << std::flush;
            if (WaitForSingleObject(process.get(), 20000) != WAIT_OBJECT_0) {
                std::cout << "PSEC_CHILD_WAIT_FAILED=" << GetLastError() << '\n' << std::flush;
                return 81;
            }
            DWORD code = 0;
            GetExitCodeProcess(process.get(), &code);
            std::cout << "PSEC_CHILD_EXIT=" << code << '\n' << std::flush;
            return static_cast<int>(code);
        } catch (const std::exception& error) {
            std::cout << "PSEC_LAUNCHER_EXCEPTION=" << error.what() << '\n' << std::flush;
            return 82;
        }
    }
    const auto parent = fs::current_path();
    const auto workspace = parent / ("hh_native_gui_probe_" + std::to_string(GetCurrentProcessId()));
    wchar_t python_location[32768]{};
    DWORD python_size = GetEnvironmentVariableW(L"HH_GUI_PYTHON_EXE", python_location, 32768);
    if (!python_size)
        python_size = SearchPathW(nullptr, L"python.exe", nullptr, 32768, python_location, nullptr);
    if (!python_size || python_size >= 32768) {
        std::cerr << "Provide a Python installation through PATH or HH_GUI_PYTHON_EXE\n";
        return 2;
    }
    const auto python = fs::path(python_location);
    const bool powershell = argc < 2 || std::string_view(argv[1]) != "cmd";
    const bool mxc = argc > 2 && std::string_view(argv[2]) == "mxc";
    const bool baseline = mxc || (argc > 2 && std::string_view(argv[2]) == "baseline");
    if (!fs::exists(python)) { std::cerr << "PYTHON_MISSING=" << python << '\n'; return 2; }
    if (!fs::create_directory(workspace)) { std::cerr << "FIXTURE_ALREADY_EXISTS\n"; return 2; }
    const auto outside = parent / (workspace.filename().wstring() + L"_outside_probe.txt");
    if (fs::exists(outside)) { std::cerr << "OUTSIDE_FIXTURE_ALREADY_EXISTS\n"; return 2; }
    struct cleanup
    {
        fs::path path, parent, outside;
        ~cleanup() {
            if (path.parent_path() == parent && path.filename().wstring().starts_with(L"hh_native_gui_probe_")) {
                std::error_code ec;
                fs::remove_all(path, ec);
                if (ec) std::cerr << "CLEANUP_ERROR=" << ec.message() << '\n';
                ec.clear();
                fs::remove(outside, ec);
                if (ec) std::cerr << "OUTSIDE_CLEANUP_ERROR=" << ec.message() << '\n';
            }
        }
    } owned{workspace, parent, outside};

    const auto script = workspace / "gui_probe.py";
    {
        std::ofstream file(script);
        file << "import tkinter as tk\n"
                "from pathlib import Path\n"
                "workspace = Path(__file__).parent\n"
                "(workspace / 'inside_psec.txt').write_text('allowed')\n"
                "print('PSEC_INSIDE_WRITE_OK',flush=True)\n"
                "try:\n"
                "    (workspace.parent / (workspace.name + '_outside_probe.txt')).write_text('bad')\n"
                "    print('PSEC_OUTSIDE_WRITE_ALLOWED',flush=True)\n"
                "except PermissionError:\n"
                "    print('PSEC_OUTSIDE_WRITE_DENIED',flush=True)\n"
                "root = tk.Tk()\n"
                "root.title('HH Native PSEC GUI Diagnostic')\n"
                "root.geometry('500x180+160+160')\n"
                "tk.Label(root,text='Native user + PSEC: visible Tk window',font=('Segoe UI',14)).pack(pady=35)\n"
                "print('PYTHON_TK_CREATED',flush=True)\n"
                "root.after(12000,root.destroy)\n"
                "root.mainloop()\n"
                "print('PYTHON_TK_CLOSED',flush=True)\n";
        if (!file) { std::cerr << "FIXTURE_WRITE_FAILED\n"; return 2; }
    }

    if (argc > 1 && std::string_view(argv[1]) == "direct")
    {
        account_sandbox::native_request direct;
        direct.workspace = workspace;
        direct.executable = python;
        direct.arguments = {L"-u", script.wstring()};
        direct.read_only_paths = {L"C:\\", L"D:\\"};
        direct.timeout_ms = 25000;
        std::atomic<bool> finished = false;
        account_sandbox::result run;
        std::jthread worker([&] { run = account_sandbox::run_native(direct); finished = true; });
        window_match window;
        bool visible = false;
        for (int i = 0; i < 75 && !finished; ++i) {
            EnumWindows(&find_window, reinterpret_cast<LPARAM>(&window));
            if (window.hwnd && window.visible) { visible = true; break; }
            Sleep(200);
        }
        worker.join();
        std::ifstream output(workspace / "sandbox_output.txt");
        const std::string data((std::istreambuf_iterator<char>(output)), std::istreambuf_iterator<char>());
        std::cout << "NATIVE_DIRECT_VISIBLE_HWND=" << visible << " pid=" << window.pid
            << " process_exit=" << run.exit_code << " stdout=" << data << '\n';
        if (run.error) std::cout << "DIRECT_ERROR=" << nlohmann::json(*run.error).dump() << '\n';
        return visible && data.find("PYTHON_TK_CREATED") != std::string::npos && !run.error ? 0 : 1;
    }

    state s;
    account_sandbox::native_request request;
    request.workspace = workspace;
    request.executable = powershell ? fs::path(L"C:\\Program Files\\PowerShell\\7\\pwsh.exe")
        : fs::path(L"C:\\Windows\\System32\\cmd.exe");
    request.arguments = powershell ? std::vector<std::wstring>{L"-NoLogo", L"-NoProfile"}
        : std::vector<std::wstring>{L"/d", L"/q"};
    request.read_only_paths = {L"C:\\", L"D:\\"};
    request.timeout_ms = MAXDWORD;
    request.startup_timeout_ms = 12000;
    request.terminal.emplace();
    request.terminal->size = {120, 30};
    request.terminal->started = {&s, [](void* p, std::uint32_t pid) {
        auto& x = *static_cast<state*>(p);
        { std::lock_guard lock(x.mutex); x.shell_pid = pid; }
        x.wake.notify_all();
        return account_sandbox::Result<void>::success();
    }};
    request.stdin_source = {&s, [](void* p, std::stop_token stop) {
        auto& x = *static_cast<state*>(p);
        std::stop_callback notification(stop, [&] { x.wake.notify_all(); });
        std::unique_lock lock(x.mutex);
        x.wake.wait(lock, [&] { return stop.stop_requested() || !x.input.empty() || x.input_closed; });
        if (stop.stop_requested() || x.input_closed)
            return account_sandbox::Result<std::optional<std::string>>::success({});
        auto value = std::move(x.input.front()); x.input.pop_front();
        ++x.input_frames;
        std::cout << "PTY_INPUT_CALLBACK_FRAME=" << x.input_frames << " bytes=" << value.size() << '\n' << std::flush;
        return account_sandbox::Result<std::optional<std::string>>::success(std::optional<std::string>(std::move(value)));
    }};
    request.stdout_sink = {&s, [](void* p, std::string_view output) {
        auto& x = *static_cast<state*>(p);
        { std::lock_guard lock(x.mutex); x.output.append(output); ++x.output_frames; }
        x.wake.notify_all();
        return account_sandbox::Result<void>::success();
    }};
    request.terminal->control_source = {&s, [](void* p, std::stop_token stop) {
        auto& x = *static_cast<state*>(p);
        std::stop_callback notification(stop, [&] { x.wake.notify_all(); });
        std::unique_lock lock(x.mutex);
        x.wake.wait(lock, [&] { return stop.stop_requested() || !x.control.empty(); });
        if (stop.stop_requested())
            return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success({});
        auto instruction = x.control.front(); x.control.pop_front();
        return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success(std::optional(instruction));
    }};
    request.terminal->control_sink = {&s, [](void* p, account_sandbox::Result<void>&& result) {
        auto& x = *static_cast<state*>(p);
        { std::lock_guard lock(x.mutex); x.kill_ack = !result.error; ++x.control_ack; }
        x.wake.notify_all();
        return account_sandbox::Result<void>::success();
    }};

    std::jthread runner([&] {
        auto result = baseline ? run_baseline(request) : account_sandbox::run_native(request);
        { std::lock_guard lock(s.mutex); s.result = std::move(result); s.finished = true; }
        s.wake.notify_all();
    });

    const bool started = until(s, 12s, [](auto& x) { return x.shell_pid != 0; });
    std::cout << "PSEC_ENABLED=" << !baseline << " SHELL_STARTED=" << started << " PID=" << s.shell_pid << '\n' << std::flush;
    bool echo = false, python_started = false, window_visible = false;
    window_match window;
    if (started)
    {
        {
            std::lock_guard lock(s.mutex);
            s.control.push_back({account_sandbox::terminal_control_kind::resize, {100, 38}});
        }
        s.wake.notify_all();
        const bool resized = until(s, 5s, [](auto& x) { return x.control_ack > 0; });
        std::cout << "PTY_RESIZE_ACK=" << resized << '\n' << std::flush;
        if (baseline) {
            const bool prompt = until(s, 7s, [](auto& x) { return x.output_frames > 0; });
            std::cout << "BASELINE_INITIAL_OUTPUT=" << prompt << "\n" << std::flush;
            Sleep(450);
        }
        send(s, "echo HH_PTY_ECHO_MARKER\r\n");
        echo = until(s, 3s, [](auto& x) { return x.output.find("HH_PTY_ECHO_MARKER") != std::string::npos; });
        std::cout << "PTY_ECHO_OBSERVED=" << echo << '\n' << std::flush;
        if (mxc) {
            wchar_t executable_path[32768]{};
            const auto length = GetModuleFileNameW(nullptr, executable_path, 32768);
            if (!length || length >= 32768) { std::cerr << "Cannot locate trusted probe executable\n"; return 2; }
            send(s, "\"" + fs::path(executable_path).string() + "\" --mxc-child \""
                + workspace.string() + "\" \"" + python.string() + "\" \"" + script.string() + "\"\r\n");
        } else send(s, "\"" + python.string() + "\" -u \"" + script.string() + "\"\r\n");
        python_started = until(s, 6s, [](auto& x) { return x.output.find("PYTHON_TK_CREATED") != std::string::npos; });
        std::cout << "TK_STDOUT_MARKER=" << python_started << '\n' << std::flush;
        for (int i = 0; i != 20; ++i) {
            EnumWindows(&find_window, reinterpret_cast<LPARAM>(&window));
            if (window.hwnd && window.visible) { window_visible = true; break; }
            Sleep(200);
        }
        std::cout << "VISIBLE_HWND=" << window_visible << " PID=" << window.pid
            << " HWND=" << window.hwnd << '\n' << std::flush;
        send(s, "exit\r\n");
    }
    if (!until(s, 17s, [](auto& x) { return x.finished; }))
    {
        std::cout << "TERMINAL_TIMEOUT_KILL_OWNED_JOB=1\n" << std::flush;
        { std::lock_guard lock(s.mutex); s.control.push_back({account_sandbox::terminal_control_kind::kill, {0, 0}}); }
        s.wake.notify_all();
    }
    if (!until(s, 8s, [](auto& x) { return x.finished; }))
    {
        std::cout << "RUNNER_STUCK=1\n" << std::flush;
        // A watchdog outside this process must terminate the standalone probe.
        // Do not destroy state while callbacks could still be accessing it.
        runner.join();
    }
    else runner.join();
    {
        std::lock_guard lock(s.mutex);
        std::cout << "RUNNER_EXIT=" << s.result.exit_code << " STARTED=" << s.result.started << '\n';
        std::cout << "INPUT_FRAMES=" << s.input_frames << " OUTPUT_FRAMES=" << s.output_frames << '\n';
        if (s.result.error) std::cout << "RUNNER_ERROR=" << nlohmann::json(*s.result.error).dump() << '\n';
        std::cout << "PTY_OUTPUT=" << s.output.substr(0, 7000) << '\n';
    }
    const bool secure = baseline && !mxc || (contains(s, "PSEC_INSIDE_WRITE_OK")
        && contains(s, "PSEC_OUTSIDE_WRITE_DENIED") && fs::exists(workspace / "inside_psec.txt")
        && !fs::exists(outside));
    std::cout << "GUI_PSEC_WRITE_BOUNDARY=" << secure << '\n';
    const bool success = echo && python_started && window_visible && secure;
    std::cout << "GUI_TERMINAL_PSEC_RESULT=" << (success ? "PASS" : "FAIL") << " mxc=" << mxc << '\n';
    return success ? 0 : 1;
}
