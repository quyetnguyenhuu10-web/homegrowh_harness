#include <session/runtime_requirements.h>
#include <tool/terminal/registry.h>
#include <Windows.h>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>

namespace fs = std::filesystem;
using json = nlohmann::json;

int main()
{
    std::string streamed_output;
    std::mutex output_mutex;
    std::map<std::uint64_t, std::string> command_output;
    std::map<std::uint64_t, bool> command_finished;
    const fs::path workspace = fs::temp_directory_path()
        / ("hh-session-v2-kill-" + std::to_string(GetCurrentProcessId()));
    struct cleanup {
        fs::path path;
        ~cleanup() { std::error_code ignored; fs::remove_all(path, ignored); }
    } owned{workspace};
    try {
        fs::create_directories(workspace);
        const auto conversation_db = workspace / "conversation-data";
        fs::create_directories(conversation_db);
        auto requirements = sessions_v2::detail::load_runtime_requirements(HH_KILL_RUNTIME_CONFIG);
        requirements.terminal_launcher_executable = HH_KILL_LAUNCHER_EXE;
        sessions_v2::detail::TerminalRegistry registry(workspace, requirements, 15000,
            [&](const std::string&, std::uint64_t command_id, std::string_view bytes, bool completed) {
                std::lock_guard lock(output_mutex);
                streamed_output.append(bytes);
                command_output[command_id].append(bytes);
                if (completed) command_finished[command_id] = true;
            }, conversation_db);
        // PTY=false is a real pipe-backed native process, but it still uses
        // the same conversation-scoped registry, logs and sandbox policy.
        const auto pipe_result = registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"pty", false},
            {"command", "echo PIPE_STDOUT & echo PIPE_STDERR 1>&2"},
            {"yield_time_ms", 8000}});
        if (pipe_result.at("running") != false || pipe_result.at("pty") != false
            || pipe_result.at("interactive") != false || pipe_result.at("exitCode") != 0
            || pipe_result.at("stdout").get<std::string>().find("PIPE_STDOUT") == std::string::npos
            || pipe_result.at("stderr").get<std::string>().find("PIPE_STDERR") == std::string::npos)
            throw std::runtime_error("PTY=false result did not include final stdout/stderr/exit code: "
                + pipe_result.dump());
        const auto pipe_id = pipe_result.at("terminalId").get<std::string>();
        const auto nonzero = registry.execute({{"operation", "terminal_command"},
            {"action", "write"}, {"terminalId", pipe_id}, {"command", "exit /b 9"},
            {"yield_time_ms", 8000}});
        if (nonzero.at("running") != false || nonzero.at("exitCode") != 9)
            throw std::runtime_error("PTY=false discarded nonzero exit code: " + nonzero.dump());
        const auto pipe_snapshot = registry.execute({{"operation", "terminal_snapshot"}});
        if (pipe_snapshot.size() != 2
            || pipe_snapshot.at(0).at("terminalId") != pipe_id
            || pipe_snapshot.at(0).at("commandId") != "1"
            || pipe_snapshot.at(0).at("command") != "echo PIPE_STDOUT & echo PIPE_STDERR 1>&2"
            || pipe_snapshot.at(0).at("status") != "completed"
            || pipe_snapshot.at(0).at("nativeStatus") != "exited"
            || pipe_snapshot.at(0).at("running") != false
            || pipe_snapshot.at(0).at("exitCode") != 0
            || pipe_snapshot.at(1).at("commandId") != "2"
            || pipe_snapshot.at(1).at("status") != "failed" || pipe_snapshot.at(1).at("exitCode") != 9)
            throw std::runtime_error("Runtime RAM snapshot lost completed/pruned command state");
        const auto pipe_manager = registry.execute({{"operation", "terminal_manager"},
            {"terminalId", pipe_id}});
        if (pipe_manager.at("commands").size() != 2)
            throw std::runtime_error("PTY=false commands were not recorded in TerminalManager");
        if (pipe_manager.at("commands").at(0).at("nativeStatus") != "exited"
            || pipe_manager.at("commands").at(0).at("status") != "completed"
            || pipe_manager.at("commands").at(0).at("exitCode") != 0
            || pipe_manager.at("commands").at(1).at("nativeStatus") != "failed"
            || pipe_manager.at("commands").at(1).at("status") != "failed"
            || pipe_manager.at("commands").at(1).at("exitCode") != 9)
            throw std::runtime_error("TerminalManager ignored native exit signals: " + pipe_manager.dump());
        // This command-line fragment suspended powershell.exe before launch
        // when passed via -Command on this machine. Pipe mode must avoid
        // exposing script content in process creation arguments.
        const auto powershell_pipe = registry.execute({{"operation", "terminal_run"},
            {"executable", "powershell.exe"}, {"arguments", json::array({"-NoLogo", "-NoProfile"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "powershell"}, {"pty", false},
            {"command", "Write-Output 'PIPE_PS_PASS'; <# python --version 2>&1 #>"},
            {"yield_time_ms", 8000}});
        if (powershell_pipe.at("running") != false || powershell_pipe.at("exitCode") != 0
            || powershell_pipe.at("stdout").get<std::string>().find("PIPE_PS_PASS") == std::string::npos)
            throw std::runtime_error("PTY=false encoded PowerShell did not finish: " + powershell_pipe.dump());
        const auto unicode_pipe = registry.execute({{"operation", "terminal_run"},
            {"executable", "powershell.exe"}, {"arguments", json::array({"-NoLogo", "-NoProfile"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "powershell"}, {"pty", false},
            {"command", "Write-Output ([string][char]0x20AC * 20000)"},
            {"yield_time_ms", 8000}});
        if (unicode_pipe.at("running") != false || unicode_pipe.at("exitCode") != 0
            || unicode_pipe.at("outputTruncated") != true
            || unicode_pipe.at("stdout").get<std::string>().size() > 32768)
            throw std::runtime_error("PTY=false truncated Unicode output is invalid: "
                + unicode_pipe.dump().substr(0, 1000));
        // JSON serialization must succeed without throwing on a clipped
        // multibyte UTF-8 scalar, while the log retains full output.
        (void)unicode_pipe.dump();
        // Pipe mode ignores caller yield_time_ms altogether; the command must
        // finish on its native completion event, even when the model asks for
        // an immediate return. The five-minute ceiling is not a kill timeout.
        const auto pipe_started_at = std::chrono::steady_clock::now();
        const auto long_pipe = registry.execute({{"operation", "terminal_run"},
            {"executable", "powershell.exe"}, {"arguments", json::array({"-NoLogo", "-NoProfile"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "powershell"}, {"pty", false},
            {"command", "Start-Sleep -Milliseconds 950; Write-Output PIPE_COMPLETED"},
            {"yield_time_ms", 0}});
        const auto pipe_elapsed = std::chrono::steady_clock::now() - pipe_started_at;
        if (long_pipe.at("running") != false || long_pipe.at("exitCode") != 0
            || long_pipe.at("stdout").get<std::string>().find("PIPE_COMPLETED") == std::string::npos
            || pipe_elapsed < std::chrono::milliseconds(800))
            throw std::runtime_error("PTY=false ignored native completion: " + long_pipe.dump());
        if (sessions_v2::detail::terminal_completion_wait_ms(false, {{"yield_time_ms", 0}})
                != sessions_v2::detail::pipe_completion_wait_ms
            || sessions_v2::detail::terminal_completion_wait_ms(false, {{"yield_time_ms", 1}}) != 300000
            || sessions_v2::detail::terminal_completion_wait_ms(false, {{"yield_time_ms", 300000}}) != 300000
            || sessions_v2::detail::terminal_completion_wait_ms(true, {{"yield_time_ms", 200}}) != 200
            || sessions_v2::detail::terminal_completion_wait_ms(true, nlohmann::json::object()) != 0)
            throw std::runtime_error("PTY/pipe wait policy does not match the tool contract");
        const auto pipe_write_start = std::chrono::steady_clock::now();
        const auto completed_pipe_write = registry.execute({{"operation", "terminal_command"},
            {"action", "write"}, {"terminalId", long_pipe.at("terminalId")},
            {"command", "Start-Sleep -Milliseconds 950; Write-Output PIPE_WRITE_COMPLETED"},
            {"yield_time_ms", 1}});
        if (completed_pipe_write.at("running") != false
            || completed_pipe_write.at("exitCode") != 0
            || completed_pipe_write.at("stdout").get<std::string>().find("PIPE_WRITE_COMPLETED") == std::string::npos
            || std::chrono::steady_clock::now() - pipe_write_start < std::chrono::milliseconds(800))
            throw std::runtime_error("PTY=false TerminalWrite returned before native completion");
        // yield_time_ms is bounded by the genuine native command completion
        // notification. Fast commands return before the deadline; long-running
        // commands return still running when the deadline expires.
        const auto completed_start = std::chrono::steady_clock::now();
        const auto completed = registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"command", "echo NATIVE_COMPLETION_SIGNAL"},
            {"yield_time_ms", 8000}});
        const auto completed_elapsed = std::chrono::steady_clock::now() - completed_start;
        if (completed.value("running", true) || completed.at("commandStatus") != "completed"
            || completed_elapsed >= std::chrono::seconds(8))
            throw std::runtime_error("TerminalRun failed to return on genuine native completion");
        const auto completed_id = completed.at("terminalId").get<std::string>();
        const auto delayed_start = std::chrono::steady_clock::now();
        const auto delayed = registry.execute({{"operation", "terminal_command"},
            {"action", "write"}, {"terminalId", completed_id},
            {"command", "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 8"},
            {"stopBefore", false}, {"yield_time_ms", 200}});
        const auto delayed_elapsed = std::chrono::steady_clock::now() - delayed_start;
        if (!delayed.value("running", false) || delayed.at("commandStatus") != "running"
            || delayed_elapsed < std::chrono::milliseconds(200))
            throw std::runtime_error("TerminalWrite did not respect native completion/deadline");
        (void)registry.execute({{"operation", "terminal_command"}, {"action", "kill"},
            {"terminalId", completed_id}});
        const auto started = registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"command", "echo HH_TERMINAL_KILL_READY"}});
        const auto id = started.at("terminalId").get<std::string>();
        const auto log_path = fs::path(started.at("logPath").get<std::string>());
        if (!fs::is_regular_file(log_path))
            throw std::runtime_error("TerminalRun did not create a command log");
        if (!started.at("running").get<bool>() || started.at("pidRole") != "native_terminal_launcher")
            throw std::runtime_error("TerminalRun did not report a running trusted launcher: " + started.dump());

        bool shell_ready = false;
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (std::chrono::steady_clock::now() < deadline) {
            std::ifstream file(log_path, std::ios::binary);
            const std::string output((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
            if (output.find("HH_TERMINAL_KILL_READY") != std::string::npos) {
                shell_ready = true;
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        if (!shell_ready)
            throw std::runtime_error("PSEC shell did not produce output before Kill: "
                + registry.execute({{"operation", "terminal_command"}, {"action", "status"},
                    {"terminalId", id}}).dump());
        const auto listed = registry.execute({{"operation", "terminal_manager"}, {"terminalId", id}});
        if (listed.at("commands").size() != 1
            || listed.at("commands").at(0).at("command") != "echo HH_TERMINAL_KILL_READY"
            || listed.at("commands").at(0).at("logPath") != log_path.string())
            throw std::runtime_error("TerminalManager failed to read the first command log");
        const auto& manager_text = listed.at("output").get_ref<const std::string&>();
        if (listed.at("title") != id || !listed.at("metadata").is_object()
            || manager_text.find("terminalId: " + id + "\ncommands: 1\n") != 0
            || manager_text.find("\ncommandId: 000001\ncommand: echo HH_TERMINAL_KILL_READY\n") == std::string::npos
            || manager_text.find("\nlogPath: " + log_path.string() + "\n") == std::string::npos)
            throw std::runtime_error("TerminalManager did not format readable multi-line output");
        bool first_completed = false;
        const auto completed_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
        while (std::chrono::steady_clock::now() < completed_deadline) {
            const auto metadata = registry.execute({{"operation", "terminal_manager"}, {"terminalId", id}});
            const auto& first = metadata.at("commands").at(0);
            if (first.at("status") == "completed" && first.at("finishReason").is_null()) {
                first_completed = true;
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        if (!first_completed) throw std::runtime_error("Command process exit did not finalize command log");
        {
            std::lock_guard lock(output_mutex);
            if (!command_finished[1] || command_output[1].find("HH_TERMINAL_KILL_READY") == std::string::npos)
                throw std::runtime_error("Command 1 stream did not deliver output and completion");
            if (command_output[1].find("__HH_COMMAND_DONE_") != std::string::npos)
                throw std::runtime_error("Command stream still injects a completion marker");
        }

        const auto written = registry.execute({{"operation", "terminal_command"}, {"action", "write"},
            {"terminalId", id}, {"command", "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"}, {"stopBefore", false}});
        if (written.at("commandId") != 2
            || !fs::exists(fs::path(written.at("logPath").get<std::string>())))
            throw std::runtime_error("TerminalWrite failed to create its own command log");
        if (written.at("pid") == started.at("pid"))
            throw std::runtime_error("Two commands unexpectedly reused the same process PID");
        HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, written.at("pid").get<DWORD>());
        if (!process) throw std::runtime_error("Could not open the active command process handle");
        struct handle_guard { HANDLE value; ~handle_guard() { CloseHandle(value); } } guard{process};
        if (WaitForSingleObject(process, 0) != WAIT_TIMEOUT)
            throw std::runtime_error("Long-running command exited before cancellation");
        const auto interrupted = registry.execute({{"operation", "terminal_command"}, {"action", "write"},
            {"terminalId", id}, {"command", "echo AFTER_CTRL_C"}, {"stopBefore", true}});
        if (interrupted.at("commandId") != 3)
            throw std::runtime_error("Ctrl+C did not start a new command log");
        {
            std::lock_guard lock(output_mutex);
            if (!command_finished[2]
                || command_output[2].find("HH_TERMINAL_KILL_READY") != std::string::npos)
                throw std::runtime_error("Command streams merged or completed the wrong command");
        }
        const auto commands = registry.execute({{"operation", "terminal_manager"}, {"terminalId", id}});
        if (commands.at("commands").size() != 3
            || commands.at("commands").at(0).at("finishReason") != nullptr
            || commands.at("commands").at(1).at("status") != "killed"
            || commands.at("commands").at(1).at("finishReason") != "Ctrl C")
            throw std::runtime_error("Ctrl+C command log metadata is incorrect: " + commands.dump());
        const auto& summary = commands.at("output").get_ref<const std::string&>();
        if (summary.find("commandId: 000002\ncommand: powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20\n"
                "status: killed\nfinish reason: Ctrl C\n") == std::string::npos
            || summary.find("commandId: 000003\ncommand: echo AFTER_CTRL_C\n") == std::string::npos)
            throw std::runtime_error("TerminalManager formatted status incorrectly");
        if (WaitForSingleObject(process, 0) != WAIT_OBJECT_0)
            throw std::runtime_error("Interrupted command PID still running after TerminalWrite");

        const auto killed = registry.execute({{"operation", "terminal_command"}, {"action", "kill"},
            {"terminalId", id}});
        if (killed.at("running") != false || killed.at("status") != "killed"
            || killed.at("killed") != true || !killed.at("error").is_null()
            || WaitForSingleObject(process, 0) != WAIT_OBJECT_0)
            throw std::runtime_error("Kill returned before launcher exited: " + killed.dump());
        if (fs::exists(conversation_db / "terminal_logs" / id))
            throw std::runtime_error("TerminalKill left its command logs behind");

        // stopBefore=false must launch an independent command, not inject text
        // into the previous command's stdin or wait for the old PID to exit.
        const auto concurrent = registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"command", "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"}});
        const auto concurrent_id = concurrent.at("terminalId").get<std::string>();
        HANDLE first_process = OpenProcess(SYNCHRONIZE, FALSE, concurrent.at("pid").get<DWORD>());
        if (!first_process) throw std::runtime_error("Cannot open first concurrently owned command");
        handle_guard first_guard{first_process};
        const auto next = registry.execute({{"operation", "terminal_command"}, {"action", "write"},
            {"terminalId", concurrent_id}, {"command", "echo CONCURRENT_COMMAND"}, {"stopBefore", false}});
        const auto previous_wait = WaitForSingleObject(first_process, 0);
        if (next.at("commandId") != 2 || next.at("pid") == concurrent.at("pid")
            || previous_wait != WAIT_TIMEOUT)
            throw std::runtime_error("Independent TerminalWrite unexpectedly reused or killed the earlier command: "
                + concurrent.dump() + " next=" + next.dump() + " wait=" + std::to_string(previous_wait));
        const auto concurrent_status = registry.execute({{"operation", "terminal_command"},
            {"action", "status"}, {"terminalId", concurrent_id}});
        if (concurrent_status.at("running") != true || concurrent_status.at("runningCommands").get<int>() < 1)
            throw std::runtime_error("TerminalStatus lost a still-running command owned by the terminal");
        (void)registry.execute({{"operation", "terminal_command"}, {"action", "kill"},
            {"terminalId", concurrent_id}});
        if (WaitForSingleObject(first_process, 0) != WAIT_OBJECT_0
            || fs::exists(conversation_db / "terminal_logs" / concurrent_id))
            throw std::runtime_error("TerminalKill failed to terminate and clean parallel command workers");

        // One TerminalWrite batch must allocate independent commandIds,
        // independent process handles, independent logs and live completion.
        // stopBefore=false must preserve the pre-existing process as well.
        const auto batch_owner = registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"command", "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"}});
        const auto batch_id = batch_owner.at("terminalId").get<std::string>();
        const auto batch = registry.execute({{"operation", "terminal_command"}, {"action", "write"},
            {"terminalId", batch_id}, {"commands", json::array({"echo BATCH_ONE", "echo BATCH_TWO", "echo BATCH_THREE"})},
            {"stopBefore", false}, {"yield_time_ms", 1}});
        if (!batch.value("batch", false) || batch.at("commands").size() != 3
            || batch.at("requested") != 3 || batch.at("started") != 3)
            throw std::runtime_error("Batch native submission lost commands: " + batch.dump());
        std::map<std::uint64_t, DWORD> native_pids;
        native_pids.emplace(batch_owner.at("commandId").get<std::uint64_t>(),
            batch_owner.at("pid").get<DWORD>());
        for (std::size_t index = 0; index < 3; ++index) {
            const auto& command = batch.at("commands").at(index);
            const auto command_id = command.at("commandId").get<std::uint64_t>();
            if (command.at("index") != index || command_id != index + 2
                || command.at("terminalId") != batch_id
                || !fs::is_regular_file(command.at("logPath").get<std::string>())
                || !native_pids.emplace(command_id, command.at("pid").get<DWORD>()).second)
                throw std::runtime_error("Batch command ID/log mismatch: " + command.dump());
        }
        const auto original = registry.execute({{"operation", "terminal_command_status"},
            {"terminalId", batch_id}, {"commandId", 1}});
        if (!original.at("running").get<bool>())
            throw std::runtime_error("Batch with stopBefore=false killed the preceding process");
        for (std::uint64_t command_id = 2; command_id <= 4; ++command_id) {
            const auto finished = registry.execute({{"operation", "terminal_command_await"},
                {"terminalId", batch_id}, {"commandId", command_id}, {"wait_ms", 9000}});
            if (finished.value("running", true) || finished.at("exitCode") != 0)
                throw std::runtime_error("Batch command did not independently complete: " + finished.dump());
        }
        const auto batch_manager = registry.execute({{"operation", "terminal_manager"}, {"terminalId", batch_id}});
        if (batch_manager.at("commands").size() != 4
            || batch_manager.at("commands").at(3).at("command") != "echo BATCH_THREE")
            throw std::runtime_error("TerminalManager lost native batch command logs");
        (void)registry.execute({{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", batch_id}});

        // The default interactive shell is PowerShell 7 when available. Its
        // PTY control sequences differ from cmd.exe. UTF-8 bytes must survive
        // stdin -> ConPTY -> output callback -> command log and live UI.
        const fs::path pwsh = L"C:\\Program Files\\PowerShell\\7\\pwsh.exe";
        if (fs::is_regular_file(pwsh)) {
            // Explicit bytes keep this regression independent of MSVC's source
            // file code page; includes Vietnamese accents, CJK and emoji.
            const std::string unicode =
                "\x54\x69\xE1\xBA\xBF\x6E\x67\x20\x56\x69\xE1\xBB\x87\x74\x3A\x20"
                "\x4E\x67\x75\x79\xE1\xBB\x85\x6E\x20\xE2\x80\x93\x20"
                "\xE6\x9D\xB1\xE4\xBA\xAC\x20\xF0\x9F\x9A\x80";
            const auto powershell = registry.execute({{"operation", "terminal_run"},
                {"executable", pwsh.string()}, {"arguments", json::array({"-NoLogo", "-NoProfile"})},
                {"working_directory", workspace.string()}, {"columns", 100}, {"rows", 28},
                {"shell", "pwsh"}, {"command", "Write-Output '" + unicode + "'"}});
            const auto ps_id = powershell.at("terminalId").get<std::string>();
            bool ps_completed = false;
            const auto ps_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
            while (std::chrono::steady_clock::now() < ps_deadline) {
                const auto metadata = registry.execute({{"operation", "terminal_manager"}, {"terminalId", ps_id}});
                if (metadata.at("commands").size() == 1
                    && metadata.at("commands").at(0).at("status") == "completed"
                    && metadata.at("commands").at(0).at("finishReason").is_null()) {
                    ps_completed = true;
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
            }
            if (!ps_completed) {
                std::ifstream file(powershell.at("logPath").get<std::string>());
                const std::string body((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
                throw std::runtime_error("PowerShell command did not finish: " + body);
            }
            std::ifstream ps_log(powershell.at("logPath").get<std::string>(), std::ios::binary);
            const std::string ps_output((std::istreambuf_iterator<char>(ps_log)), std::istreambuf_iterator<char>());
            ps_log.close();
            if (ps_output.find(unicode, ps_output.find("\noutput:\n")) == std::string::npos)
                throw std::runtime_error("Terminal log lost UTF-8 source output");
            {
                std::lock_guard lock(output_mutex);
                if (streamed_output.find(unicode) == std::string::npos)
                    throw std::runtime_error("Terminal UI stream lost UTF-8 source output");
            }
            // Failed npm must finish the command, not leave it running just
            // because the native executable returned a nonzero exit code.
            const auto npm_failed = registry.execute({{"operation", "terminal_command"},
                {"action", "write"}, {"terminalId", ps_id},
                {"command", "npm run hh-no-such-script"}, {"stopBefore", false}});
            const auto failed_log = fs::path(npm_failed.at("logPath").get<std::string>());
            bool failure_completed = false;
            const auto failed_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
            while (std::chrono::steady_clock::now() < failed_deadline) {
                const auto metadata = registry.execute({{"operation", "terminal_manager"}, {"terminalId", ps_id}});
                const auto& command = metadata.at("commands").at(1);
                if (command.at("status") == "failed" && command.at("exitCode").is_number_integer()
                    && command.at("exitCode").get<int>() != 0
                    && command.at("finishReason").is_null()) {
                    failure_completed = true;
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
            }
            if (!failure_completed) {
                std::ifstream file(failed_log, std::ios::binary);
                const std::string body((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
                throw std::runtime_error("Failed npm command remained running: " + body);
            }
            const auto server = registry.execute({{"operation", "terminal_command"},
                {"action", "write"}, {"terminalId", ps_id},
                {"command", "while ($true) { Start-Sleep -Milliseconds 100 }"}, {"stopBefore", false}});
            if (server.at("commandStatus") != "running")
                throw std::runtime_error("Long-lived foreground command finished unexpectedly");
            std::this_thread::sleep_for(std::chrono::milliseconds(800));
            const auto running_server = registry.execute({{"operation", "terminal_manager"}, {"terminalId", ps_id}});
            if (running_server.at("commands").at(2).at("status") != "running")
                throw std::runtime_error("Long-lived server was incorrectly marked completed");
            (void)registry.execute({{"operation", "terminal_command"},
                {"action", "write"}, {"terminalId", ps_id},
                {"command", "Write-Output 'AFTER_SERVER_STOP'"}, {"stopBefore", true}});
            const auto stopped_server = registry.execute({{"operation", "terminal_manager"}, {"terminalId", ps_id}});
            if (stopped_server.at("commands").at(2).at("status") != "killed"
                || stopped_server.at("commands").at(2).at("finishReason") != "Ctrl C")
                throw std::runtime_error("Interrupted server did not record Ctrl C");
            (void)registry.execute({{"operation", "terminal_command"}, {"action", "kill"},
                {"terminalId", ps_id}});
            if (fs::exists(conversation_db / "terminal_logs" / ps_id))
                throw std::runtime_error("PowerShell log was not deleted on kill");
        }
        // Host shutdown (including Ctrl+C) removes terminals even when the
        // model never called TerminalKill for them.
        const auto pending = registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"command", "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 25"}});
        const auto pending_id = pending.at("terminalId").get<std::string>();
        const auto pending_log = fs::path(pending.at("logPath").get<std::string>());
        if (!fs::exists(pending_log))
            throw std::runtime_error("Terminal for owner shutdown had no log");
        HANDLE pending_process = OpenProcess(SYNCHRONIZE, FALSE, pending.at("pid").get<DWORD>());
        if (!pending_process) throw std::runtime_error("Cannot inspect shutdown-owned process");
        handle_guard pending_guard{pending_process};
        registry.shutdown();
        if (fs::exists(conversation_db / "terminal_logs" / pending_id))
            throw std::runtime_error("Host owner shutdown left terminal logs behind");
        if (WaitForSingleObject(pending_process, 0) != WAIT_OBJECT_0)
            throw std::runtime_error("Host owner shutdown left terminal process running");
        std::cout << "SESSION_V2_COMMAND_PID_LIFECYCLE_PASS pid=" << written.at("pid").get<DWORD>() << '\n';
        return 0;
    } catch (const sessions_v2::ErrorException& e) {
        std::cerr << json(e.error()).dump() << '\n';
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
    }
    { std::lock_guard lock(output_mutex); std::cerr << "PTY_OUTPUT=" << streamed_output << '\n'; }
    return 1;
}
