#include "event_port_fixture.h"
#include <session/runtime_requirements.h>
#include <tool/terminal/registry.h>
#include <tool/terminal/broker.h>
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

// TerminalRun returns one batch for both fresh and reused terminals.
// Single-command tests inspect the native entry without losing its batch contract.
static json single_command(const json& batch)
{
    if (batch.value("batch", false) != true || batch.at("commands").size() != 1 || batch.at("requested") != 1)
        throw std::runtime_error("TerminalRun did not return a one-command batch: " + batch.dump());
    auto entry = batch.at("commands").at(0);
    entry["pty"] = batch.at("pty");
    return entry;
}

static json await_command(sessions_v2::detail::TerminalRegistry& registry, const json& launched,
                          std::uint32_t wait_ms)
{
    return registry.execute({{"operation", "terminal_command_await"},
                             {"terminalId", launched.at("terminalId")},
                             {"commandId", launched.at("commandId")},
                             {"wait_ms", wait_ms}});
}

int main()
{
    std::string streamed_output;
    std::mutex output_mutex;
    std::map<std::uint64_t, std::string> command_output;
    std::map<std::uint64_t, bool> command_finished;
    const fs::path workspace =
        fs::temp_directory_path() / ("hh-session-v2-kill-" + std::to_string(GetCurrentProcessId()));
    struct cleanup
    {
        fs::path path;
        ~cleanup()
        {
            std::error_code ignored;
            fs::remove_all(path, ignored);
        }
    } owned{workspace};
    try
    {
        fs::create_directories(workspace);
        const auto conversation_db = workspace / "conversation-data";
        fs::create_directories(conversation_db);
        auto requirements = sessions_v2::detail::load_runtime_requirements(HH_KILL_RUNTIME_CONFIG);
        requirements.terminal_launcher_executable = HH_KILL_LAUNCHER_EXE;
        sessions_v2::detail::TerminalRegistry registry(test_event_port(),
            workspace, requirements, 15000,
            [&](const std::string&, std::uint64_t command_id, std::string_view bytes, bool completed)
            {
                std::lock_guard lock(output_mutex);
                streamed_output.append(bytes);
                command_output[command_id].append(bytes);
                if (completed)
                    command_finished[command_id] = true;
            },
            conversation_db);
        // PTY=false is a real pipe-backed native process, but it still uses
        // the same conversation-scoped registry, logs and sandbox policy.
        const auto pipe_launched = single_command(
            registry.execute({{"operation", "terminal_run"},
                              {"executable", "cmd.exe"},
                              {"arguments", json::array({"/D", "/Q"})},
                              {"working_directory", workspace.string()},
                              {"columns", 80},
                              {"rows", 25},
                              {"shell", "cmd"},
                              {"pty", false},
                              {"commands", json::array({"echo PIPE_STDOUT & echo PIPE_STDERR 1>&2"})},
                              {"yield_time_ms", 8000}}));
        const auto pipe_result = await_command(registry, pipe_launched, 8000);
        if (pipe_result.at("running") != false || pipe_result.at("pty") != false ||
            pipe_result.at("interactive") != false || pipe_result.at("exitCode") != 0 ||
            pipe_result.at("stdout").get<std::string>().find("PIPE_STDOUT") == std::string::npos ||
            pipe_result.at("stderr").get<std::string>().find("PIPE_STDERR") == std::string::npos)
            throw std::runtime_error("PTY=false result did not include final stdout/stderr/exit code: " +
                                     pipe_result.dump());
        const auto pipe_id = pipe_result.at("terminalId").get<std::string>();
        const auto nonzero_launched = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"terminalId", pipe_id},
             {"commands", json::array({"echo NONZERO_STDOUT & echo NONZERO_STDERR 1>&2 & exit /b 9"})},
             {"yield_time_ms", 8000}}));
        const auto nonzero = await_command(registry, nonzero_launched, 8000);
        if (nonzero.at("running") != false || nonzero.at("exitCode") != 9 ||
            nonzero.at("runnerExitCode") != 9 || nonzero.at("status") != "exited" ||
            nonzero.at("commandStatus") != "completed" || !nonzero.at("error").is_null() ||
            nonzero.at("stdout").get<std::string>().find("NONZERO_STDOUT") == std::string::npos ||
            nonzero.at("stderr").get<std::string>().find("NONZERO_STDERR") == std::string::npos)
            throw std::runtime_error("A nonzero exit is valid terminal output, not a tool error: " +
                                     nonzero.dump());
        const auto pipe_snapshot = registry.execute({{"operation", "terminal_snapshot"}});
        if (pipe_snapshot.size() != 2 || pipe_snapshot.at(0).at("terminalId") != pipe_id ||
            pipe_snapshot.at(0).at("commandId") != "1" ||
            pipe_snapshot.at(0).at("command") != "echo PIPE_STDOUT & echo PIPE_STDERR 1>&2" ||
            pipe_snapshot.at(0).at("status") != "completed" ||
            pipe_snapshot.at(0).at("nativeStatus") != "exited" ||
            pipe_snapshot.at(0).at("running") != false || pipe_snapshot.at(0).at("exitCode") != 0 ||
            pipe_snapshot.at(1).at("commandId") != "2" || pipe_snapshot.at(1).at("status") != "completed" ||
            pipe_snapshot.at(1).at("nativeStatus") != "exited" || pipe_snapshot.at(1).at("exitCode") != 9)
            throw std::runtime_error("Runtime RAM snapshot lost completed/pruned command state");
        const auto pipe_manager =
            registry.execute({{"operation", "terminal_manager"}, {"terminalId", pipe_id}});
        if (pipe_manager.at("commands").size() != 2)
            throw std::runtime_error("PTY=false commands were not recorded in TerminalManager");
        if (pipe_manager.at("commands").at(0).at("nativeStatus") != "exited" ||
            pipe_manager.at("commands").at(0).at("status") != "completed" ||
            pipe_manager.at("commands").at(0).at("exitCode") != 0 ||
            pipe_manager.at("commands").at(1).at("nativeStatus") != "exited" ||
            pipe_manager.at("commands").at(1).at("status") != "completed" ||
            pipe_manager.at("commands").at(1).at("exitCode") != 9)
            throw std::runtime_error("TerminalManager ignored native exit signals: " + pipe_manager.dump());
        // A Python/pytest-like exit 2 must retain BOTH streams as model data.
        const auto pytest_like = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "powershell.exe"},
             {"arguments", json::array({"-NoLogo", "-NoProfile"})},
             {"working_directory", workspace.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "powershell"},
             {"pty", false},
             {"commands", json::array({"Write-Output 'PYTEST_COLLECTION_ERROR'; "
                                       "[Console]::Error.WriteLine('DLL_LOAD_FAILED'); exit 2"})}}));
        const auto pytest_result = await_command(registry, pytest_like, 8000);
        if (pytest_result.at("exitCode") != 2 || pytest_result.at("status") != "exited" ||
            !pytest_result.at("error").is_null() ||
            pytest_result.at("stdout").get<std::string>().find("PYTEST_COLLECTION_ERROR") ==
                std::string::npos ||
            pytest_result.at("stderr").get<std::string>().find("DLL_LOAD_FAILED") == std::string::npos)
            throw std::runtime_error("Pytest exit 2 lost its valid stdout/stderr result: " +
                                     pytest_result.dump());
        // PTY output is merged into the native stream/log but keeps exit code.
        const auto pty_nonzero =
            single_command(registry.execute({{"operation", "terminal_run"},
                                             {"executable", "cmd.exe"},
                                             {"arguments", json::array({"/D", "/Q"})},
                                             {"working_directory", workspace.string()},
                                             {"columns", 80},
                                             {"rows", 25},
                                             {"shell", "cmd"},
                                             {"pty", true},
                                             {"commands", json::array({"echo PTY_NONZERO & exit /b 7"})}}));
        const auto pty_finished = await_command(registry, pty_nonzero, 8000);
        if (pty_finished.at("exitCode") != 7 || pty_finished.at("status") != "exited" ||
            !pty_finished.at("error").is_null() || pty_finished.at("commandStatus") != "completed")
            throw std::runtime_error("PTY nonzero exit was incorrectly converted into tool failure: " +
                                     pty_finished.dump());
        std::ifstream pty_log(pty_finished.at("logPath").get<std::string>(), std::ios::binary);
        const std::string pty_text((std::istreambuf_iterator<char>(pty_log)),
                                   std::istreambuf_iterator<char>());
        pty_log.close(); // Windows Job teardown must be able to remove log files.
        if (pty_text.find("PTY_NONZERO") == std::string::npos)
            throw std::runtime_error("PTY exit 7 discarded terminal output log");
        // This command-line fragment suspended powershell.exe before launch
        // when passed via -Command on this machine. Pipe mode must avoid
        // exposing script content in process creation arguments.
        const auto powershell_launched = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "powershell.exe"},
             {"arguments", json::array({"-NoLogo", "-NoProfile"})},
             {"working_directory", workspace.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "powershell"},
             {"pty", false},
             {"commands", json::array({"Write-Output 'PIPE_PS_PASS'; <# python --version 2>&1 #>"})},
             {"yield_time_ms", 8000}}));
        const auto powershell_pipe = await_command(registry, powershell_launched, 8000);
        if (powershell_pipe.at("running") != false || powershell_pipe.at("exitCode") != 0 ||
            powershell_pipe.at("stdout").get<std::string>().find("PIPE_PS_PASS") == std::string::npos)
            throw std::runtime_error("PTY=false encoded PowerShell did not finish: " +
                                     powershell_pipe.dump());
        const auto unicode_launched = single_command(
            registry.execute({{"operation", "terminal_run"},
                              {"executable", "powershell.exe"},
                              {"arguments", json::array({"-NoLogo", "-NoProfile"})},
                              {"working_directory", workspace.string()},
                              {"columns", 80},
                              {"rows", 25},
                              {"shell", "powershell"},
                              {"pty", false},
                              {"commands", json::array({"Write-Output ([string][char]0x20AC * 20000)"})},
                              {"yield_time_ms", 8000}}));
        const auto unicode_pipe = await_command(registry, unicode_launched, 8000);
        if (unicode_pipe.at("running") != false || unicode_pipe.at("exitCode") != 0 ||
            unicode_pipe.at("outputTruncated") != true ||
            unicode_pipe.at("stdout").get<std::string>().size() > 32768)
            throw std::runtime_error("PTY=false truncated Unicode output is invalid: " +
                                     unicode_pipe.dump().substr(0, 1000));
        // JSON serialization must succeed without throwing on a clipped
        // multibyte UTF-8 scalar, while the log retains full output.
        (void)unicode_pipe.dump();
        // Pipe mode ignores caller yield_time_ms altogether; the command must
        // finish on its native completion event, even when the model asks for
        // an immediate return. The seven-minute ceiling is not a kill timeout.
        const auto pipe_started_at = std::chrono::steady_clock::now();
        const auto long_pipe_launched = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "powershell.exe"},
             {"arguments", json::array({"-NoLogo", "-NoProfile"})},
             {"working_directory", workspace.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "powershell"},
             {"pty", false},
             {"commands", json::array({"Start-Sleep -Milliseconds 950; Write-Output PIPE_COMPLETED"})},
             {"yield_time_ms", 0}}));
        const auto long_pipe = await_command(registry, long_pipe_launched, 8000);
        const auto pipe_elapsed = std::chrono::steady_clock::now() - pipe_started_at;
        if (long_pipe.at("running") != false || long_pipe.at("exitCode") != 0 ||
            long_pipe.at("stdout").get<std::string>().find("PIPE_COMPLETED") == std::string::npos ||
            pipe_elapsed < std::chrono::milliseconds(800))
            throw std::runtime_error("PTY=false ignored native completion: " + long_pipe.dump());
        if (sessions_v2::detail::terminal_completion_wait_ms(false, {{"yield_time_ms", 0}}) !=
                sessions_v2::detail::pipe_completion_wait_ms ||
            sessions_v2::detail::terminal_completion_wait_ms(false, {{"yield_time_ms", 1}}) != 420000 ||
            sessions_v2::detail::terminal_completion_wait_ms(false, {{"yield_time_ms", 300000}}) != 420000 ||
            sessions_v2::detail::terminal_completion_wait_ms(true, {{"yield_time_ms", 200}}) != 200 ||
            sessions_v2::detail::terminal_completion_wait_ms(true, nlohmann::json::object()) != 0)
            throw std::runtime_error("PTY/pipe wait policy does not match the tool contract");
        const auto pipe_write_start = std::chrono::steady_clock::now();
        const auto pipe_write_launched = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"terminalId", long_pipe.at("terminalId")},
             {"commands", json::array({"Start-Sleep -Milliseconds 950; Write-Output PIPE_WRITE_COMPLETED"})},
             {"yield_time_ms", 1}}));
        const auto completed_pipe_write = await_command(registry, pipe_write_launched, 8000);
        if (completed_pipe_write.at("running") != false || completed_pipe_write.at("exitCode") != 0 ||
            completed_pipe_write.at("stdout").get<std::string>().find("PIPE_WRITE_COMPLETED") ==
                std::string::npos ||
            std::chrono::steady_clock::now() - pipe_write_start < std::chrono::milliseconds(800))
            throw std::runtime_error("PTY=false reused TerminalRun returned before native completion");
        // yield_time_ms is bounded by the genuine native command completion
        // notification. Fast commands return before the deadline; long-running
        // commands return still running when the deadline expires.
        const auto completed_start = std::chrono::steady_clock::now();
        const auto completion_launched =
            single_command(registry.execute({{"operation", "terminal_run"},
                                             {"executable", "cmd.exe"},
                                             {"arguments", json::array({"/D", "/Q"})},
                                             {"working_directory", workspace.string()},
                                             {"columns", 80},
                                             {"rows", 25},
                                             {"shell", "cmd"},
                                             {"commands", json::array({"echo NATIVE_COMPLETION_SIGNAL"})},
                                             {"yield_time_ms", 8000}}));
        const auto completed = await_command(registry, completion_launched, 8000);
        const auto completed_elapsed = std::chrono::steady_clock::now() - completed_start;
        if (completed.value("running", true) || completed.at("commandStatus") != "completed" ||
            completed_elapsed >= std::chrono::seconds(8))
            throw std::runtime_error("TerminalRun failed to return on genuine native completion");
        const auto completed_id = completed.at("terminalId").get<std::string>();
        const auto delayed_start = std::chrono::steady_clock::now();
        const auto delayed_launched = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"terminalId", completed_id},
             {"commands",
              json::array({"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 8"})},
             {"yield_time_ms", 200}}));
        const auto delayed = await_command(registry, delayed_launched, 200);
        const auto delayed_elapsed = std::chrono::steady_clock::now() - delayed_start;
        if (!delayed.value("running", false) || delayed.at("commandStatus") != "running" ||
            delayed_elapsed < std::chrono::milliseconds(200))
            throw std::runtime_error("Reused TerminalRun did not respect native completion/deadline");
        (void)registry.execute(
            {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", completed_id}});
        const auto started =
            single_command(registry.execute({{"operation", "terminal_run"},
                                             {"executable", "cmd.exe"},
                                             {"arguments", json::array({"/D", "/Q"})},
                                             {"working_directory", workspace.string()},
                                             {"columns", 80},
                                             {"rows", 25},
                                             {"shell", "cmd"},
                                             {"commands", json::array({"echo HH_TERMINAL_KILL_READY"})}}));
        const auto id = started.at("terminalId").get<std::string>();
        const auto log_path = fs::path(started.at("logPath").get<std::string>());
        if (!fs::is_regular_file(log_path))
            throw std::runtime_error("TerminalRun did not create a command log");
        if (started.at("pidRole") != "native_terminal_launcher" || started.at("pid").get<DWORD>() == 0 ||
            started.at("commandId") != 1)
            throw std::runtime_error("TerminalRun did not report a trusted command identity: " +
                                     started.dump());

        bool shell_ready = false;
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (std::chrono::steady_clock::now() < deadline)
        {
            std::ifstream file(log_path, std::ios::binary);
            const std::string output((std::istreambuf_iterator<char>(file)),
                                     std::istreambuf_iterator<char>());
            if (output.find("HH_TERMINAL_KILL_READY") != std::string::npos)
            {
                shell_ready = true;
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        if (!shell_ready)
            throw std::runtime_error(
                "PSEC shell did not produce output before Kill: " +
                registry
                    .execute({{"operation", "terminal_command"}, {"action", "status"}, {"terminalId", id}})
                    .dump());
        const auto listed = registry.execute({{"operation", "terminal_manager"}, {"terminalId", id}});
        if (listed.at("commands").size() != 1 ||
            listed.at("commands").at(0).at("command") != "echo HH_TERMINAL_KILL_READY" ||
            listed.at("commands").at(0).at("logPath") != log_path.string())
            throw std::runtime_error("TerminalManager failed to read the first command log");
        const auto& manager_text = listed.at("output").get_ref<const std::string&>();
        if (listed.at("title") != id || !listed.at("metadata").is_object() ||
            manager_text.find("terminalId: " + id + "\ncommands: 1\n") != 0 ||
            manager_text.find("\ncommandId: 000001\ncommand: echo HH_TERMINAL_KILL_READY\n") ==
                std::string::npos ||
            manager_text.find("\nlogPath: " + log_path.string() + "\n") == std::string::npos)
            throw std::runtime_error("TerminalManager did not format readable multi-line output");
        bool first_completed = false;
        const auto completed_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
        while (std::chrono::steady_clock::now() < completed_deadline)
        {
            const auto metadata = registry.execute({{"operation", "terminal_manager"}, {"terminalId", id}});
            const auto& first = metadata.at("commands").at(0);
            if (first.at("status") == "completed" && first.at("finishReason").is_null())
            {
                first_completed = true;
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        if (!first_completed)
            throw std::runtime_error("Command process exit did not finalize command log");
        {
            std::lock_guard lock(output_mutex);
            if (!command_finished[1] || command_output[1].find("HH_TERMINAL_KILL_READY") == std::string::npos)
                throw std::runtime_error("Command 1 stream did not deliver output and completion");
            if (command_output[1].find("__HH_COMMAND_DONE_") != std::string::npos)
                throw std::runtime_error("Command stream still injects a completion marker");
        }

        const auto written = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"terminalId", id},
             {"commands",
              json::array({"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"})}}));
        if (written.at("commandId") != 2 || !fs::exists(fs::path(written.at("logPath").get<std::string>())))
            throw std::runtime_error("Reused TerminalRun failed to create its own command log");
        if (written.at("pid") == started.at("pid"))
            throw std::runtime_error("Two commands unexpectedly reused the same process PID");
        HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, written.at("pid").get<DWORD>());
        if (!process)
            throw std::runtime_error("Could not open the active command process handle");
        struct handle_guard
        {
            HANDLE value;
            ~handle_guard() { CloseHandle(value); }
        } guard{process};
        if (WaitForSingleObject(process, 0) != WAIT_TIMEOUT)
            throw std::runtime_error("Long-running command exited before cancellation");
        const auto independent =
            single_command(registry.execute({{"operation", "terminal_run"},
                                             {"terminalId", id},
                                             {"commands", json::array({"echo AFTER_INDEPENDENT_RUN"})},
                                             {"yield_time_ms", 8000}}));
        if (independent.at("commandId") != 3 || independent.at("pid") == written.at("pid") ||
            WaitForSingleObject(process, 0) != WAIT_TIMEOUT)
            throw std::runtime_error("Reusing a terminal implicitly interrupted its prior process");
        const auto long_command = registry.execute(
            {{"operation", "terminal_command_status"}, {"terminalId", id}, {"commandId", 2}});
        if (!long_command.at("running").get<bool>())
            throw std::runtime_error("Older command lost its independent running state");
        const auto commands = registry.execute({{"operation", "terminal_manager"}, {"terminalId", id}});
        if (commands.at("commands").size() != 3 ||
            commands.at("commands").at(0).at("finishReason") != nullptr ||
            commands.at("commands").at(1).at("status") != "running" ||
            !commands.at("commands").at(1).at("finishReason").is_null())
            throw std::runtime_error("Concurrent TerminalRun mutated a live command: " + commands.dump());
        const auto& summary = commands.at("output").get_ref<const std::string&>();
        if (summary.find("commandId: 000002\ncommand: powershell.exe -NoProfile -NonInteractive -Command "
                         "Start-Sleep -Seconds 20\n"
                         "status: running\n") == std::string::npos ||
            summary.find("commandId: 000003\ncommand: echo AFTER_INDEPENDENT_RUN\n") == std::string::npos)
            throw std::runtime_error("TerminalManager formatted status incorrectly");
        if (WaitForSingleObject(process, 0) != WAIT_TIMEOUT)
            throw std::runtime_error(
                "TerminalRun killed an earlier process without an explicit TerminalKill");

        const auto killed =
            registry.execute({{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", id}});
        if (killed.at("running") != false || killed.at("status") != "killed" || killed.at("killed") != true ||
            !killed.at("error").is_null() || WaitForSingleObject(process, 0) != WAIT_OBJECT_0)
            throw std::runtime_error("Kill returned before launcher exited: " + killed.dump());
        if (fs::exists(conversation_db / "terminal_logs" / id))
            throw std::runtime_error("TerminalKill left its command logs behind");

        // Reusing TerminalRun must launch a separate process without injecting
        // text into or terminating the command that was already running.
        const auto concurrent = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "cmd.exe"},
             {"arguments", json::array({"/D", "/Q"})},
             {"working_directory", workspace.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "cmd"},
             {"commands",
              json::array({"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"})}}));
        const auto concurrent_id = concurrent.at("terminalId").get<std::string>();
        HANDLE first_process = OpenProcess(SYNCHRONIZE, FALSE, concurrent.at("pid").get<DWORD>());
        if (!first_process)
            throw std::runtime_error("Cannot open first concurrently owned command");
        handle_guard first_guard{first_process};
        const auto next =
            single_command(registry.execute({{"operation", "terminal_run"},
                                             {"terminalId", concurrent_id},
                                             {"commands", json::array({"echo CONCURRENT_COMMAND"})}}));
        const auto previous_wait = WaitForSingleObject(first_process, 0);
        if (next.at("commandId") != 2 || next.at("pid") == concurrent.at("pid") ||
            previous_wait != WAIT_TIMEOUT)
            throw std::runtime_error(
                "Independent TerminalRun unexpectedly reused or killed the earlier command: " +
                concurrent.dump() + " next=" + next.dump() + " wait=" + std::to_string(previous_wait));
        const auto concurrent_status = registry.execute(
            {{"operation", "terminal_command"}, {"action", "status"}, {"terminalId", concurrent_id}});
        if (concurrent_status.at("running") != true || concurrent_status.at("runningCommands").get<int>() < 1)
            throw std::runtime_error("TerminalStatus lost a still-running command owned by the terminal");
        (void)registry.execute(
            {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", concurrent_id}});
        if (WaitForSingleObject(first_process, 0) != WAIT_OBJECT_0 ||
            fs::exists(conversation_db / "terminal_logs" / concurrent_id))
            throw std::runtime_error("TerminalKill failed to terminate and clean parallel command workers");

        // One reused TerminalRun batch must allocate independent commandIds,
        // process handles, logs and live completion, preserving existing work.
        const auto batch_owner = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "cmd.exe"},
             {"arguments", json::array({"/D", "/Q"})},
             {"working_directory", workspace.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "cmd"},
             {"commands",
              json::array({"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"})}}));
        const auto batch_id = batch_owner.at("terminalId").get<std::string>();
        const auto batch = registry.execute(
            {{"operation", "terminal_run"},
             {"terminalId", batch_id},
             {"commands", json::array({"echo BATCH_ONE", "echo BATCH_TWO", "echo BATCH_THREE"})},
             {"yield_time_ms", 1}});
        if (!batch.value("batch", false) || batch.at("commands").size() != 3 || batch.at("requested") != 3 ||
            batch.at("started") != 3)
            throw std::runtime_error("Batch native submission lost commands: " + batch.dump());
        std::map<std::uint64_t, DWORD> native_pids;
        native_pids.emplace(batch_owner.at("commandId").get<std::uint64_t>(),
                            batch_owner.at("pid").get<DWORD>());
        for (std::size_t index = 0; index < 3; ++index)
        {
            const auto& command = batch.at("commands").at(index);
            const auto command_id = command.at("commandId").get<std::uint64_t>();
            if (command.at("index") != index || command_id != index + 2 ||
                command.at("terminalId") != batch_id ||
                !fs::is_regular_file(command.at("logPath").get<std::string>()) ||
                !native_pids.emplace(command_id, command.at("pid").get<DWORD>()).second)
                throw std::runtime_error("Batch command ID/log mismatch: " + command.dump());
        }
        const auto original = registry.execute(
            {{"operation", "terminal_command_status"}, {"terminalId", batch_id}, {"commandId", 1}});
        if (!original.at("running").get<bool>())
            throw std::runtime_error("TerminalRun batch killed the preceding process implicitly");
        for (std::uint64_t command_id = 2; command_id <= 4; ++command_id)
        {
            const auto finished = registry.execute({{"operation", "terminal_command_await"},
                                                    {"terminalId", batch_id},
                                                    {"commandId", command_id},
                                                    {"wait_ms", 9000}});
            if (finished.value("running", true) || finished.at("exitCode") != 0)
                throw std::runtime_error("Batch command did not independently complete: " + finished.dump());
        }
        const auto batch_manager =
            registry.execute({{"operation", "terminal_manager"}, {"terminalId", batch_id}});
        if (batch_manager.at("commands").size() != 4 ||
            batch_manager.at("commands").at(3).at("command") != "echo BATCH_THREE")
            throw std::runtime_error("TerminalManager lost native batch command logs");
        (void)registry.execute(
            {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", batch_id}});

        // TerminalInput must target the chosen command's stdin, never the
        // latest command or all running PTYs sharing the same terminalId.
        const auto input_batch =
            registry.execute({{"operation", "terminal_run"},
                              {"executable", "cmd.exe"},
                              {"arguments", json::array({"/D", "/Q"})},
                              {"working_directory", workspace.string()},
                              {"columns", 80},
                              {"rows", 25},
                              {"shell", "cmd"},
                              {"commands", json::array({"set /p ANSWER=FIRST? & echo FIRST_INPUT_DONE",
                                                        "set /p ANSWER=SECOND? & echo SECOND_INPUT_DONE"})}});
        const auto input_id = input_batch.at("terminalId").get<std::string>();
        if (input_batch.at("commands").size() != 2 || input_batch.at("commands").at(0).at("commandId") != 1 ||
            input_batch.at("commands").at(1).at("commandId") != 2)
            throw std::runtime_error("Interactive TerminalRun did not allocate independent native IDs");
        bool rejected_unknown_input = false;
        try
        {
            (void)registry.execute({{"operation", "terminal_command"},
                                    {"action", "input"},
                                    {"terminalId", input_id},
                                    {"commandId", 999},
                                    {"bytes", json::array({89, 13})}});
        }
        catch (const sessions_v2::ErrorException& issue)
        {
            rejected_unknown_input = issue.error().type == "state_error";
        }
        if (!rejected_unknown_input)
            throw std::runtime_error("TerminalInput accepted unknown native commandId");
        const auto second_input = registry.execute({{"operation", "terminal_command"},
                                                    {"action", "input"},
                                                    {"terminalId", input_id},
                                                    {"commandId", 2},
                                                    {"bytes", json::array({89, 69, 83, 13})}});
        if (second_input.at("status") != "queued" || second_input.at("commandId") != 2 ||
            second_input.at("queuedBytes") != 4)
            throw std::runtime_error("TerminalInput lost its exact native command receipt");
        const auto second_result = registry.execute({{"operation", "terminal_command_await"},
                                                     {"terminalId", input_id},
                                                     {"commandId", 2},
                                                     {"wait_ms", 10000}});
        if (second_result.value("running", true) || second_result.at("exitCode") != 0)
            throw std::runtime_error("Targeted second command failed to finish after input");
        const auto first_still_running = registry.execute(
            {{"operation", "terminal_command_status"}, {"terminalId", input_id}, {"commandId", 1}});
        if (!first_still_running.value("running", false))
            throw std::runtime_error("TerminalInput mistakenly delivered second command's stdin to first");
        (void)registry.execute({{"operation", "terminal_command"},
                                {"action", "input"},
                                {"terminalId", input_id},
                                {"commandId", 1},
                                {"bytes", json::array({89, 69, 83, 13})}});
        const auto first_result = registry.execute({{"operation", "terminal_command_await"},
                                                    {"terminalId", input_id},
                                                    {"commandId", 1},
                                                    {"wait_ms", 10000}});
        if (first_result.value("running", true) || first_result.at("exitCode") != 0)
            throw std::runtime_error("First command did not finish after its own targeted input");
        (void)registry.execute(
            {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", input_id}});

        // The default interactive shell is PowerShell 7 when available. Its
        // PTY control sequences differ from cmd.exe. UTF-8 bytes must survive
        // stdin -> ConPTY -> output callback -> command log and live UI.
        const fs::path pwsh = L"C:\\Program Files\\PowerShell\\7\\pwsh.exe";
        if (fs::is_regular_file(pwsh))
        {
            // Explicit bytes keep this regression independent of MSVC's source
            // file code page; includes Vietnamese accents, CJK and emoji.
            const std::string unicode = "\x54\x69\xE1\xBA\xBF\x6E\x67\x20\x56\x69\xE1\xBB\x87\x74\x3A\x20"
                                        "\x4E\x67\x75\x79\xE1\xBB\x85\x6E\x20\xE2\x80\x93\x20"
                                        "\xE6\x9D\xB1\xE4\xBA\xAC\x20\xF0\x9F\x9A\x80";
            const auto powershell = single_command(
                registry.execute({{"operation", "terminal_run"},
                                  {"executable", pwsh.string()},
                                  {"arguments", json::array({"-NoLogo", "-NoProfile"})},
                                  {"working_directory", workspace.string()},
                                  {"columns", 100},
                                  {"rows", 28},
                                  {"shell", "pwsh"},
                                  {"commands", json::array({"Write-Output '" + unicode + "'"})}}));
            const auto ps_id = powershell.at("terminalId").get<std::string>();
            bool ps_completed = false;
            const auto ps_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
            while (std::chrono::steady_clock::now() < ps_deadline)
            {
                const auto metadata =
                    registry.execute({{"operation", "terminal_manager"}, {"terminalId", ps_id}});
                if (metadata.at("commands").size() == 1 &&
                    metadata.at("commands").at(0).at("status") == "completed" &&
                    metadata.at("commands").at(0).at("finishReason").is_null())
                {
                    ps_completed = true;
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
            }
            if (!ps_completed)
            {
                std::ifstream file(powershell.at("logPath").get<std::string>());
                const std::string body((std::istreambuf_iterator<char>(file)),
                                       std::istreambuf_iterator<char>());
                throw std::runtime_error("PowerShell command did not finish: " + body);
            }
            std::ifstream ps_log(powershell.at("logPath").get<std::string>(), std::ios::binary);
            const std::string ps_output((std::istreambuf_iterator<char>(ps_log)),
                                        std::istreambuf_iterator<char>());
            ps_log.close();
            if (ps_output.find(unicode, ps_output.find("\noutput:\n")) == std::string::npos)
                throw std::runtime_error("Terminal log lost UTF-8 source output");
            {
                std::lock_guard lock(output_mutex);
                if (streamed_output.find(unicode) == std::string::npos)
                    throw std::runtime_error("Terminal UI stream lost UTF-8 source output");
            }
            // A nonzero PowerShell exit remains a completed terminal result
            // even when the script itself reports failure.
            const auto npm_failed = single_command(registry.execute({{"operation", "terminal_run"},
                                                                     {"terminalId", ps_id},
                                                                     {"commands", json::array({"exit 9"})}}));
            const auto failed_log = fs::path(npm_failed.at("logPath").get<std::string>());
            bool failure_completed = false;
            const auto failed_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
            while (std::chrono::steady_clock::now() < failed_deadline)
            {
                const auto metadata =
                    registry.execute({{"operation", "terminal_manager"}, {"terminalId", ps_id}});
                const auto& command = metadata.at("commands").at(1);
                if (command.at("status") == "completed" && command.at("nativeStatus") == "exited" &&
                    command.at("exitCode") == 9 && command.at("finishReason").is_null())
                {
                    failure_completed = true;
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
            }
            if (!failure_completed)
            {
                std::ifstream file(failed_log, std::ios::binary);
                const std::string body((std::istreambuf_iterator<char>(file)),
                                       std::istreambuf_iterator<char>());
                throw std::runtime_error("Nonzero PowerShell command did not finalize: " + body);
            }
            const auto server = single_command(registry.execute(
                {{"operation", "terminal_run"},
                 {"terminalId", ps_id},
                 {"commands", json::array({"while ($true) { Start-Sleep -Milliseconds 100 }"})}}));
            if (server.at("commandStatus") != "running")
                throw std::runtime_error("Long-lived foreground command finished unexpectedly");
            std::this_thread::sleep_for(std::chrono::milliseconds(800));
            const auto running_server =
                registry.execute({{"operation", "terminal_manager"}, {"terminalId", ps_id}});
            if (running_server.at("commands").at(2).at("status") != "running")
                throw std::runtime_error("Long-lived server was incorrectly marked completed");
            const auto while_running = single_command(
                registry.execute({{"operation", "terminal_run"},
                                  {"terminalId", ps_id},
                                  {"commands", json::array({"Write-Output 'WHILE_SERVER_LIVE'"})},
                                  {"yield_time_ms", 8000}}));
            const auto server_status = registry.execute({{"operation", "terminal_command_status"},
                                                         {"terminalId", ps_id},
                                                         {"commandId", server.at("commandId")}});
            if (while_running.at("commandId") != 4 || !server_status.value("running", false))
                throw std::runtime_error("New command implicitly stopped a long-lived PowerShell server");
            (void)registry.execute(
                {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", ps_id}});
            if (fs::exists(conversation_db / "terminal_logs" / ps_id))
                throw std::runtime_error("PowerShell log was not deleted on kill");
        }
        // Host shutdown (including Ctrl+C) removes terminals even when the
        // model never called TerminalKill for them.
        const auto pending = single_command(registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "cmd.exe"},
             {"arguments", json::array({"/D", "/Q"})},
             {"working_directory", workspace.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "cmd"},
             {"commands",
              json::array({"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 25"})}}));
        const auto pending_id = pending.at("terminalId").get<std::string>();
        const auto pending_log = fs::path(pending.at("logPath").get<std::string>());
        if (!fs::exists(pending_log))
            throw std::runtime_error("Terminal for owner shutdown had no log");
        HANDLE pending_process = OpenProcess(SYNCHRONIZE, FALSE, pending.at("pid").get<DWORD>());
        if (!pending_process)
            throw std::runtime_error("Cannot inspect shutdown-owned process");
        handle_guard pending_guard{pending_process};
        registry.shutdown();
        if (fs::exists(conversation_db / "terminal_logs" / pending_id))
            throw std::runtime_error("Host owner shutdown left terminal logs behind");
        if (WaitForSingleObject(pending_process, 0) != WAIT_OBJECT_0)
            throw std::runtime_error("Host owner shutdown left terminal process running");
        std::cout << "SESSION_V2_COMMAND_PID_LIFECYCLE_PASS pid=" << written.at("pid").get<DWORD>() << '\n';
        return 0;
    }
    catch (const sessions_v2::ErrorException& e)
    {
        std::cerr << json(e.error()).dump() << '\n';
    }
    catch (const std::exception& e)
    {
        std::cerr << e.what() << '\n';
    }
    {
        std::lock_guard lock(output_mutex);
        std::cerr << "PTY_OUTPUT=" << streamed_output.substr(0, 2000) << '\n';
    }
    return 1;
}
