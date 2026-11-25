#include "event_port_fixture.h"
#include <session/runtime_requirements.h>
#include <tool/terminal/broker.h>
#include <tool/terminal/registry.h>
#include <Windows.h>
#include <filesystem>
#include <iostream>
#include <fstream>
#include <map>
#include <set>
#include <stdexcept>
#include <string>
#include <condition_variable>
#include <chrono>
using json = nlohmann::json;
namespace fs = std::filesystem;
int main()
{
    const auto dir =
        fs::temp_directory_path() / ("hh-terminal-per-command-" + std::to_string(GetCurrentProcessId()));
    struct Clean
    {
        fs::path p;
        ~Clean()
        {
            std::error_code ignored;
            fs::remove_all(p, ignored);
        }
    } clean{dir};
    try
    {
        fs::create_directories(dir / "db");
        auto requirements = sessions_v2::detail::load_runtime_requirements(HH_BATCH_RUNTIME_CONFIG);
        requirements.terminal_launcher_executable = HH_BATCH_LAUNCHER_EXE;
        using Times = sessions_v2::detail::TerminalRegistry::CompletionTimes;
        std::map<std::string, Times> completions;
        std::mutex mutex;
        std::condition_variable completed;
        sessions_v2::detail::TerminalRegistry registry(test_event_port(),
            dir, requirements, 15000,
            [&](const std::string& terminal, std::string_view, bool done, Times times)
            {
                if (done)
                {
                    std::lock_guard guard(mutex);
                    completions[terminal] = times;
                    completed.notify_all();
                }
            },
            dir / "db");
        const auto group = registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "cmd.exe"},
             {"arguments", json::array({"/D", "/Q"})},
             {"working_directory", dir.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "cmd"},
             {"pty", false},
             {"commands",
              json::array({"echo FIRST_COMMAND",
                           "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 6",
                           "echo THIRD_COMMAND"})}});
        if (group.contains("terminalId"))
            throw std::runtime_error("Batch still advertises a shared terminalId");
        if (!group.value("batch", false) || group.at("commands").size() != 3 || group.at("started") != 3)
            throw std::runtime_error("Batch failed: " + group.dump().substr(0, 1600));
        std::set<std::string> ids;
        for (const auto& e : group.at("commands"))
        {
            auto id = e.at("terminalId").get<std::string>();
            if (!ids.insert(id).second || !fs::exists(e.at("logPath").get<std::string>()))
                throw std::runtime_error("Native terminal identity/log not unique: " + e.dump());
            if (!e.contains("startedAtMs") || !e.at("startedAtMs").is_number_integer()
                || e.at("startedAtMs").get<std::int64_t>() <= 0)
                throw std::runtime_error("TerminalRun omitted per-command native start timestamp");
        }
        const auto entry = group.at("commands");
        auto await = [&](const json& e)
        {
            return registry.execute({{"operation", "terminal_command_await"},
                                     {"terminalId", e.at("terminalId")},
                                     {"wait_ms", 10000}});
        };
        auto first = await(entry.at(0)), third = await(entry.at(2));
        for (const auto& finished : {first, third})
            if (!finished.contains("startedAtMs") || !finished.contains("finishedAtMs")
                || finished.at("finishedAtMs").get<std::int64_t>()
                    < finished.at("startedAtMs").get<std::int64_t>())
                throw std::runtime_error("Completed command lost its independent native duration");
        auto assert_completion_times = [&](const json& status)
        {
            const auto id = status.at("terminalId").get<std::string>();
            std::unique_lock guard(mutex);
            if (!completed.wait_for(guard, std::chrono::seconds(5), [&] { return completions.contains(id); }))
                throw std::runtime_error("Missing correlated completion callback");
            const auto& times = completions.at(id);
            if (!times || times->first != status.at("startedAtMs").get<std::int64_t>() ||
                times->second != status.at("finishedAtMs").get<std::int64_t>())
                throw std::runtime_error("Completion callback changed authoritative terminal timestamps");
        };
        assert_completion_times(first);
        assert_completion_times(third);
        if (first.at("exitCode") != 0 || third.at("exitCode") != 0 ||
            first.at("stdout").get<std::string>().find("FIRST_COMMAND") == std::string::npos ||
            third.at("stdout").get<std::string>().find("THIRD_COMMAND") == std::string::npos)
            throw std::runtime_error("Independent quick process output/exit mismatch");
        auto still = registry.execute(
            {{"operation", "terminal_command_status"}, {"terminalId", entry.at(1).at("terminalId")}});
        if (!still.value("running", false))
            throw std::runtime_error("Long command did not retain native running state");
        if (!still.contains("startedAtMs") || still.contains("finishedAtMs"))
            throw std::runtime_error("Still-running native command must not receive batch completion time");
        const auto follow = registry.execute({{"operation", "terminal_run"},
                                              {"executable", "cmd.exe"},
                                              {"arguments", json::array({"/D", "/Q"})},
                                              {"working_directory", dir.string()},
                                              {"columns", 80},
                                              {"rows", 25},
                                              {"shell", "cmd"},
                                              {"pty", false},
                                              {"commands", json::array({"echo NEW_TERMINAL"})}});
        auto newer = follow.at("commands").at(0);
        if (ids.contains(newer.at("terminalId").get<std::string>()))
            throw std::runtime_error("New independent run reused a terminal ID");
        auto newdone = await(newer);
        if (newdone.at("exitCode") != 0 ||
            newdone.at("stdout").get<std::string>().find("NEW_TERMINAL") == std::string::npos)
            throw std::runtime_error("Independent run did not spawn a new terminal");
        for (const auto& e : entry)
        {
            const auto managed =
                registry.execute({{"operation", "terminal_manager"}, {"terminalId", e.at("terminalId")}});
            if (managed.at("commands").size() != 1 || managed.at("commands").at(0).contains("commandId") ||
                managed.at("terminalId") != e.at("terminalId") || managed.at("logPath") != e.at("logPath") ||
                !managed.at("status").is_string())
                throw std::runtime_error("Manager retained multiple commands under one terminal");
        }
        const auto selected = registry.execute(
            {{"operation", "terminal_manager"},
             {"terminalIds", json::array({entry.at(0).at("terminalId"), entry.at(1).at("terminalId")})}});
        if (selected.at("terminals").size() != 2 || selected.at("commands").size() != 2 ||
            selected.at("terminals").at(0).at("terminalId") ==
                selected.at("terminals").at(1).at("terminalId") ||
            selected.at("terminals").at(0).at("logPath") == selected.at("terminals").at(1).at("logPath"))
            throw std::runtime_error("Manager grouped independently owned terminal status/logs");
        const auto listed = registry.execute({{"operation", "terminal_list"}});
        if (listed.at("terminals").size() != 4)
            throw std::runtime_error("TerminalList did not list four independent owners");
        const auto killed = registry.execute({{"operation", "terminal_command"},
                                              {"action", "kill"},
                                              {"terminalId", entry.at(1).at("terminalId")}});
        if (killed.at("status") != "killed" || killed.value("running", true))
            throw std::runtime_error("TerminalKill did not stop target");
        if (fs::exists(dir / "db" / "terminal_logs" / entry.at(1).at("terminalId").get<std::string>()))
            throw std::runtime_error("TerminalKill left target logs");
        const auto after_kill = registry.execute(
            {{"operation", "terminal_manager"}, {"terminalId", entry.at(1).at("terminalId")}});
        if (after_kill.at("status") != "killed" || after_kill.at("running") != false)
            throw std::runtime_error("TerminalManager hid native status after target log cleanup");
        for (auto index : {0, 2})
        {
            auto status = registry.execute(
                {{"operation", "terminal_command_status"}, {"terminalId", entry.at(index).at("terminalId")}});
            if (status.at("exitCode") != 0 || !fs::exists(status.at("logPath").get<std::string>()))
                throw std::runtime_error("Killing target destroyed a sibling terminal");
        }
        // An interactive PTY must have its own stdin queue, native completion
        // and terminalId, even when both commands arrive in one provider call.
        const auto pty_group =
            registry.execute({{"operation", "terminal_run"},
                              {"executable", "cmd.exe"},
                              {"arguments", json::array({"/D", "/Q"})},
                              {"working_directory", dir.string()},
                              {"columns", 80},
                              {"rows", 25},
                              {"shell", "cmd"},
                              {"pty", true},
                              {"commands", json::array({"set /p ANSWER=FIRST? & echo FIRST_DONE",
                                                        "set /p ANSWER=SECOND? & echo SECOND_DONE"})}});
        if (pty_group.at("commands").size() != 2 || pty_group.at("started") != 2)
            throw std::runtime_error("PTY commands were not started independently");
        const auto first_pty = pty_group.at("commands").at(0);
        const auto second_pty = pty_group.at("commands").at(1);
        if (first_pty.at("terminalId") == second_pty.at("terminalId") || first_pty.contains("commandId") ||
            second_pty.contains("commandId"))
            throw std::runtime_error("PTY command IDs were shared");
        const auto ack = registry.execute({{"operation", "terminal_command"},
                                           {"action", "input"},
                                           {"terminalId", second_pty.at("terminalId")},
                                           {"bytes", json::array({89, 69, 83, 13})}});
        if (ack.at("terminalId") != second_pty.at("terminalId") || ack.at("status") != "queued" ||
            ack.at("queuedBytes") != 4 || ack.contains("commandId"))
            throw std::runtime_error("TerminalInput receipt is not terminalId-only");
        const auto second_finished = await(second_pty);
        if (second_finished.value("running", true) || second_finished.at("exitCode") != 0)
            throw std::runtime_error("Second PTY stdin/completion failed");
        const auto first_pending = registry.execute(
            {{"operation", "terminal_command_status"}, {"terminalId", first_pty.at("terminalId")}});
        if (!first_pending.value("running", false))
            throw std::runtime_error("Second PTY input incorrectly ended first PTY");
        bool obsolete_id_rejected = false;
        try
        {
            (void)registry.execute({{"operation", "terminal_command"},
                                    {"action", "input"},
                                    {"terminalId", first_pty.at("terminalId")},
                                    {"commandId", 1},
                                    {"bytes", json::array({89, 69, 83, 13})}});
        }
        catch (const sessions_v2::ErrorException&)
        {
            obsolete_id_rejected = true;
        }
        if (!obsolete_id_rejected)
            throw std::runtime_error("TerminalInput accepted obsolete commandId argument");
        registry.execute({{"operation", "terminal_command"},
                          {"action", "input"},
                          {"terminalId", first_pty.at("terminalId")},
                          {"bytes", json::array({89, 69, 83, 13})}});
        const auto first_finished = await(first_pty);
        if (first_finished.value("running", true) || first_finished.at("exitCode") != 0)
            throw std::runtime_error("First PTY did not complete after its own input");
        assert_completion_times(second_finished);
        assert_completion_times(first_finished);
        registry.shutdown();
        // The model-facing broker must return a single provider tool result,
        // with two distinct native terminal IDs and one shared wait budget.
        sessions_v2::detail::TerminalBroker broker(dir, requirements, 15000, "", dir / "db");
        auto invoke = [&](const std::string& tool, const json& plan)
        {
            json packet{
                {"tool_call", {{"function", {{"name", tool}}}}},
                {"result",
                 {{"content",
                   json{{"results", json::array({{{"ok", true}, {"value", plan}, {"error", nullptr}}})}}
                       .dump()}}}};
            broker.finish(packet, {}, account_sandbox::network_access::none);
            const auto item =
                json::parse(packet.at("result").at("content").get<std::string>()).at("results").at(0);
            if (!item.value("ok", false))
                throw std::runtime_error("Broker tool failed: " + item.dump().substr(0, 1000));
            return item.at("value");
        };
        const auto began = std::chrono::steady_clock::now();
        const auto broker_batch = invoke(
            "TerminalRun",
            {{"operation", "terminal_run"},
             {"executable", "cmd.exe"},
             {"arguments", json::array({"/D", "/Q"})},
             {"working_directory", dir.string()},
             {"columns", 80},
             {"rows", 25},
             {"shell", "cmd"},
             {"pty", true},
             {"yield_time_ms", 300},
             {"commands",
              json::array({"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 4",
                           "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 4"})}});
        const auto elapsed = std::chrono::steady_clock::now() - began;
        if (elapsed > std::chrono::seconds(3) || broker_batch.at("commands").size() != 2 ||
            broker_batch.at("commands").at(0).at("terminalId") ==
                broker_batch.at("commands").at(1).at("terminalId") ||
            broker_batch.at("commands").at(0).contains("commandId") ||
            broker_batch.at("commands").at(1).contains("commandId"))
            throw std::runtime_error("Broker grouped command identities or multiplied wait budget: " +
                                     broker_batch.dump().substr(0, 1500));
        const auto broker_first = broker_batch.at("commands").at(0).at("terminalId");
        const auto broker_second = broker_batch.at("commands").at(1).at("terminalId");
        invoke("TerminalKill",
               {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", broker_first}});
        const auto broker_manager =
            invoke("TerminalManager", {{"operation", "terminal_manager"}, {"terminalId", broker_second}});
        if (broker_manager.at("commands").size() != 1 ||
            broker_manager.at("commands").at(0).at("terminalId") != broker_second)
            throw std::runtime_error("Broker killed or regrouped the sibling terminal");
        invoke("TerminalKill",
               {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", broker_second}});
        std::cout << "ONE_COMMAND_ONE_TERMINAL_PASS: 3 unique terminal IDs, no commandId, "
                     "independent exits/logs, targeted kill, "
                     "2 isolated PTYs, completion callbacks, and broker correlation"
                  << std::endl;
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "ONE_COMMAND_ONE_TERMINAL_FAIL: " << e.what() << std::endl;
        return 1;
    }
}
