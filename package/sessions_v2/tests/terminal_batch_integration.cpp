#include <session/runtime_requirements.h>
#include <tool/terminal/broker.h>
#include <tool/terminal/registry.h>
#include <Windows.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <mutex>
#include <stdexcept>

namespace fs = std::filesystem;
using json = nlohmann::json;

int main()
{
    const auto workspace = fs::temp_directory_path()
        / ("hh-terminal-batch-" + std::to_string(GetCurrentProcessId()));
    struct cleanup { fs::path directory; ~cleanup() {
        std::error_code ignored; fs::remove_all(directory, ignored);
    } } cleanup{workspace};
    try {
        fs::create_directories(workspace);
        const auto conversation_db = workspace / "owned-conversation";
        fs::create_directories(conversation_db);
        auto requirements = sessions_v2::detail::load_runtime_requirements(HH_BATCH_RUNTIME_CONFIG);
        requirements.terminal_launcher_executable = HH_BATCH_LAUNCHER_EXE;
        std::mutex mutex;
        std::map<std::uint64_t, bool> completed;
        std::map<std::pair<std::string, std::uint64_t>, std::string> raw_streams;
        sessions_v2::detail::TerminalRegistry registry(workspace, requirements, 15000,
            [&](const std::string& terminal_id, std::uint64_t id, std::string_view bytes, bool done) {
                std::lock_guard lock(mutex);
                if (done) completed[id] = true;
                else raw_streams[{terminal_id, id}].append(bytes);
            }, conversation_db);
        const auto original = registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"command", "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"}});
        const auto terminal_id = original.at("terminalId").get<std::string>();
        const auto batch = registry.execute({{"operation", "terminal_command"},
            {"action", "write"}, {"terminalId", terminal_id},
            {"commands", json::array({"echo BATCH_A", "echo BATCH_B", "echo BATCH_C"})},
            {"stopBefore", false}, {"yield_time_ms", 0}});
        if (!batch.value("batch", false) || batch.at("commands").size() != 3
            || batch.at("started") != 3 || batch.at("requested") != 3)
            throw std::runtime_error("Batch didn't start all native commands");
        const auto old_status = registry.execute({{"operation", "terminal_command_status"},
            {"terminalId", terminal_id}, {"commandId", 1}});
        if (!old_status.value("running", false))
            throw std::runtime_error("Batch interrupted an earlier command despite stopBefore=false");
        // The .log header is not a native process completion receipt.
        // Simulate a stale/early "completed" header while the native Job is
        // still running. Manager must report the worker's actual signal.
        const auto spoof_log_status = [](const fs::path& path, std::string_view status) {
            std::ifstream input(path, std::ios::binary);
            const std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
            const auto marker = text.find("\nstatus: ");
            if (marker == std::string::npos || status.size() != 9)
                throw std::runtime_error("Malformed fixture log header");
            std::fstream file(path, std::ios::in | std::ios::out | std::ios::binary);
            file.seekp(static_cast<std::streamoff>(marker + sizeof("\nstatus: ") - 1));
            file.write(status.data(), static_cast<std::streamsize>(status.size()));
            file.flush();
            if (!file) throw std::runtime_error("Could not spoof log header for manager regression");
        };
        const auto spoof_finish_reason = [](const fs::path& path) {
            std::ifstream input(path, std::ios::binary);
            const std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
            const auto marker = text.find("\nfinish reason: ");
            if (marker == std::string::npos) throw std::runtime_error("Missing finish reason header");
            std::fstream file(path, std::ios::in | std::ios::out | std::ios::binary);
            file.seekp(static_cast<std::streamoff>(marker + sizeof("\nfinish reason: ") - 1));
            file.write("Ctrl C", 6);
            file.flush();
            if (!file) throw std::runtime_error("Could not spoof finish reason");
        };
        spoof_log_status(original.at("logPath").get<std::string>(), "completed");
        spoof_finish_reason(original.at("logPath").get<std::string>());
        const auto manager_while_running = registry.execute({{"operation", "terminal_manager"},
            {"terminalId", terminal_id}});
        if (manager_while_running.at("commands").at(0).at("status") != "running"
            || manager_while_running.at("commands").at(0).at("nativeStatus") != "running"
            || manager_while_running.at("commands").at(0).at("running") != true
            || !manager_while_running.at("commands").at(0).at("finishReason").is_null()
            || !manager_while_running.at("commands").at(0).at("exitCode").is_null())
            throw std::runtime_error("Manager trusted a forged completed log instead of native Job state");
        std::map<DWORD, std::uint64_t> pids;
        pids.emplace(original.at("pid").get<DWORD>(), 1);
        for (std::size_t index = 0; index < 3; ++index) {
            const auto& command = batch.at("commands").at(index);
            const auto command_id = command.at("commandId").get<std::uint64_t>();
            const auto pid = command.at("pid").get<DWORD>();
            if (command_id != index + 2 || command.at("index") != index
                || !pids.emplace(pid, command_id).second
                || !fs::is_regular_file(command.at("logPath").get<std::string>()))
                throw std::runtime_error("Batch lost command ID/PID/log correlation");
            const auto finished = registry.execute({{"operation", "terminal_command_await"},
                {"terminalId", terminal_id}, {"commandId", command_id}, {"wait_ms", 10000}});
            if (finished.value("running", true) || finished.at("exitCode") != 0)
                throw std::runtime_error("Native batch command did not complete");
        }
        spoof_log_status(batch.at("commands").at(0).at("logPath").get<std::string>(), "running  ");
        spoof_finish_reason(batch.at("commands").at(0).at("logPath").get<std::string>());
        {
            std::lock_guard lock(mutex);
            for (std::uint64_t id = 2; id <= 4; ++id)
                if (!completed[id]) throw std::runtime_error("Missing native command-specific completion callback");
        }
        const auto manager = registry.execute({{"operation", "terminal_manager"}, {"terminalId", terminal_id}});
        if (manager.at("commands").size() != 4)
            throw std::runtime_error("TerminalManager omitted batch's command-scoped log files");
        if (manager.at("commands").at(1).at("status") != "completed"
            || manager.at("commands").at(1).at("nativeStatus") != "exited"
            || !manager.at("commands").at(1).at("finishReason").is_null()
            || manager.at("commands").at(1).at("exitCode") != 0)
            throw std::runtime_error("Manager trusted stale running log rather than native completion");
        // Another TerminalWrite prunes finished process objects. The native
        // commandId must still correlate to its retained status after pruning.
        const auto followup = registry.execute({{"operation", "terminal_command"},
            {"action", "write"}, {"terminalId", terminal_id},
            {"command", "echo FOLLOWUP"}, {"stopBefore", false}, {"yield_time_ms", 0}});
        if (followup.at("commandId") != 5)
            throw std::runtime_error("Follow-up changed the original native command ID allocation");
        for (std::uint64_t id = 2; id <= 3; ++id) {
            const auto retained = registry.execute({{"operation", "terminal_command_status"},
                {"terminalId", terminal_id}, {"commandId", id}});
            if (retained.at("commandId") != id || retained.value("running", true)
                || retained.at("exitCode") != 0
                || !fs::is_regular_file(retained.at("logPath").get<std::string>()))
                throw std::runtime_error("Pruned batch command lost its native status: " + retained.dump());
        }
        const auto pruned_manager = registry.execute({{"operation", "terminal_manager"},
            {"terminalId", terminal_id}});
        if (pruned_manager.at("commands").at(1).at("status") != "completed"
            || pruned_manager.at("commands").at(1).at("exitCode") != 0
            || pruned_manager.at("commands").at(1).at("running") != false)
            throw std::runtime_error("Manager lost retained native completion after pruning");
        registry.execute({{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", terminal_id}});

        // The first command's *existing* log must be a readable transcript;
        // TerminalWrite logs, native output callbacks and event/DB deltas
        // still contain the exact ANSI bytes from the child process.
        // Use the native PowerShell shell's encoded command argument; passing
        // this script via nested cmd.exe quotes expands '$e' incorrectly.
        const auto colored_command = "$e=[char]27; "
            "[Console]::Out.Write($e+'[31mRED'+$e+'[0m'+[char]13+'DONE'+[char]10)";
        const auto clean_run = registry.execute({{"operation", "terminal_run"},
            {"executable", "powershell.exe"}, {"arguments", json::array({"-NoProfile"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "powershell"}, {"pty", false}, {"command", colored_command}});
        const auto clean_terminal_id = clean_run.at("terminalId").get<std::string>();
        const auto raw_write = registry.execute({{"operation", "terminal_command"},
            {"action", "write"}, {"terminalId", clean_terminal_id},
            {"command", colored_command}, {"stopBefore", false}});
        if (clean_run.at("exitCode") != 0 || raw_write.at("exitCode") != 0)
            throw std::runtime_error("Colored pipe fixtures did not complete: run="
                + clean_run.dump().substr(0, 1500) + "; write=" + raw_write.dump().substr(0, 1500));
        const auto file_text = [](const json& result) {
            std::ifstream file(result.at("logPath").get<std::string>(), std::ios::binary);
            if (!file) throw std::runtime_error("Missing native command log");
            return std::string(std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>());
        };
        const auto filtered_log = file_text(clean_run);
        const auto original_log = file_text(raw_write);
        const auto log_output = [](const std::string& file) -> std::string_view {
            const auto position = file.find("\noutput:\n");
            if (position == std::string::npos) throw std::runtime_error("Missing command log output header");
            return std::string_view(file).substr(position + sizeof("\noutput:\n") - 1);
        };
        const auto filtered_output = log_output(filtered_log);
        const auto original_output = log_output(original_log);
        const auto escape = char(27);
        if (filtered_output.find("DONE") == std::string::npos
            || filtered_output.find("RED") != std::string::npos
            || filtered_output.find(escape) != std::string::npos
            || original_output.find("RED") == std::string::npos
            || original_output.find(escape) == std::string::npos)
            throw std::runtime_error("TerminalRun/TerminalWrite logs did not follow separate filter rules: run="
                + std::string(filtered_output) + "; write=" + std::string(original_output));
        {
            std::lock_guard lock(mutex);
            const auto& run_bytes = raw_streams.at({clean_terminal_id, 1});
            const auto& write_bytes = raw_streams.at({clean_terminal_id, 2});
            if (run_bytes.find(escape) == std::string::npos
                || write_bytes.find(escape) == std::string::npos)
                throw std::runtime_error("Log filtering corrupted raw live output needed by UI/DB/events");
        }
        registry.execute({{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", clean_terminal_id}});

        // Exercise the actual broker's TOOL RESULT deadline rather than just
        // registry launch. Three long commands must share ONE 600ms wait,
        // not each receive a fresh 600ms. They stay alive at the deadline.
        sessions_v2::detail::TerminalBroker broker(workspace, requirements, 15000,
            "", conversation_db);
        const auto invoke = [&](std::string_view name, const json& plan) -> json {
            json packet{{"tool_call", {{"function", {{"name", name}}}}},
                {"result", {{"content", json{{"results", json::array({{
                    {"ok", true}, {"value", plan}, {"error", nullptr}
                }})}}.dump()}}}};
            broker.finish(packet, {}, account_sandbox::network_access::none);
            const auto value = json::parse(packet.at("result").at("content").get<std::string>())
                .at("results").at(0);
            if (!value.value("ok", false)) throw std::runtime_error("Broker returned error: " + value.dump());
            return value.at("value");
        };
        const auto created = invoke("TerminalRun", {{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/D", "/Q"})},
            {"working_directory", workspace.string()}, {"columns", 80}, {"rows", 25},
            {"shell", "cmd"}, {"command", "echo BROKER_STARTED"}, {"yield_time_ms", 0}});
        const auto broker_id = created.at("terminalId").get<std::string>();
        const auto began = std::chrono::steady_clock::now();
        const auto waited = invoke("TerminalWrite", {{"operation", "terminal_command"},
            {"action", "write"}, {"terminalId", broker_id},
            {"commands", json::array({
                "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 5",
                "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 5",
                "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 5"
            })}, {"stopBefore", false}, {"yield_time_ms", 600}});
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - began).count();
        const auto launch_ms = waited.at("launchElapsedMs").get<std::int64_t>();
        if (!waited.value("batch", false) || waited.at("commands").size() != 3
            || waited.at("runningCount") != 3 || launch_ms <= 0 || elapsed < launch_ms
            || elapsed - launch_ms > 1300)
            throw std::runtime_error("Broker used a per-command wait rather than one batch deadline: "
                + std::to_string(elapsed) + "ms total, " + std::to_string(launch_ms)
                + "ms native launch; " + waited.dump().substr(0, 1200));
        for (std::size_t i = 0; i < 3; ++i)
            if (waited.at("commands").at(i).at("commandId") != i + 2)
                throw std::runtime_error("Broker returned wrong commandId order");
        invoke("TerminalKill", {{"operation", "terminal_command"}, {"action", "kill"},
            {"terminalId", broker_id}});
        std::cout << "TERMINAL_BATCH_NATIVE_PASS: distinct command IDs, PIDs, logs, completion signals, 600ms shared broker deadline\n";
        return 0;
    } catch (const std::exception& cause) {
        std::cerr << "TERMINAL_BATCH_NATIVE_FAIL: " << cause.what() << '\n';
        return 1;
    }
}
