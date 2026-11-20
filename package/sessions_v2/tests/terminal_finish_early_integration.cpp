#include "event_port_fixture.h"
#include <session/runtime_requirements.h>
#include <tool/terminal/registry.h>
#include <tool/terminal/result_text.h>
#include <error/error.shared_leaf.h>
#include <Windows.h>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <future>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>

namespace fs = std::filesystem;
using json = nlohmann::json;

int main()
{
    const auto workspace =
        fs::temp_directory_path() / ("hh-terminal-finish-early-" + std::to_string(GetCurrentProcessId()));
    struct Cleanup
    {
        fs::path path;
        ~Cleanup()
        {
            std::error_code ignored;
            fs::remove_all(path, ignored);
        }
    } cleanup{workspace};
    try
    {
        fs::create_directories(workspace / "conversation");
        auto runtime = sessions_v2::detail::load_runtime_requirements(HH_EARLY_RUNTIME_CONFIG);
        runtime.terminal_launcher_executable = HH_EARLY_LAUNCHER_EXE;
        sessions_v2::detail::TerminalRegistry registry(test_event_port(), workspace, runtime, 15000, {},
                                                       workspace / "conversation");
        const auto run = [&](bool pty, const std::string& command)
        {
            const auto batch = registry.execute({{"operation", "terminal_run"},
                                                 {"executable", "cmd.exe"},
                                                 {"arguments", json::array({"/D", "/Q"})},
                                                 {"working_directory", workspace.string()},
                                                 {"columns", 80},
                                                 {"rows", 25},
                                                 {"shell", "cmd"},
                                                 {"pty", pty},
                                                 {"commands", json::array({command})}});
            if (!batch.value("batch", false) || batch.at("commands").size() != 1 || batch.at("started") != 1)
                throw std::runtime_error("Could not launch native command: " + batch.dump());
            return batch.at("commands").at(0);
        };
        const auto command_status = [&](const json& started)
        {
            return registry.execute(
                {{"operation", "terminal_command_status"}, {"terminalId", started.at("terminalId")}});
        };
        const auto await = [&](const json& started)
        {
            return registry.execute({{"operation", "terminal_command_await"},
                                     {"terminalId", started.at("terminalId")},
                                     {"wait_ms", 20000}});
        };
        const auto expect_error = [&](const json& plan, const std::string& expected)
        {
            try
            {
                (void)registry.execute(plan);
            }
            catch (const sessions_v2::ErrorException& failure)
            {
                if (failure.error().type != expected || json(failure.error()).size() != 6)
                    throw std::runtime_error("Wrong native error: " + json(failure.error()).dump());
                return;
            }
            throw std::runtime_error("Invalid finish_early was accepted");
        };

        // A child still running after its first output must be stopped by
        // this action while preserving its already emitted stdout/stderr.
        const auto running =
            run(false, "echo FINISH_EARLY_STDOUT & echo FINISH_EARLY_STDERR 1>&2 & "
                       "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 25");
        const auto sibling = run(false, "echo SIBLING_UNTOUCHED");
        const auto id = running.at("terminalId").get<std::string>();
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
        while (command_status(running).value("stdout", std::string{}).find("FINISH_EARLY_STDOUT") ==
               std::string::npos)
        {
            if (std::chrono::steady_clock::now() >= deadline)
                throw std::runtime_error("Pipe did not publish its first output");
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }
        auto pending = std::async(std::launch::async, [&] { return await(running); });
        const auto stopped = registry.execute({{"operation", "terminal_command"},
                                               {"action", "finish_early"},
                                               {"terminalId", id},
                                               {"message", "User requested a partial result"}});
        if (pending.wait_for(std::chrono::seconds(5)) != std::future_status::ready)
            throw std::runtime_error("In-flight TerminalRun await did not wake after early finish");
        const auto awaited = pending.get();
        const auto sibling_result = await(sibling);
        if (sibling_result.at("status") != "exited" || sibling_result.at("exitCode") != 0 ||
            sibling_result.at("stdout").get<std::string>().find("SIBLING_UNTOUCHED") == std::string::npos)
            throw std::runtime_error("Early finish affected a sibling process: " + sibling_result.dump());
        for (const auto* result : {&stopped, &awaited})
        {
            if (result->at("status") != "stopped_by_user" || result->value("running", true) ||
                !result->at("exitCode").is_null() || !result->at("error").is_null() ||
                result->at("userMessage") != "User requested a partial result" ||
                result->at("stdout").get<std::string>().find("FINISH_EARLY_STDOUT") == std::string::npos ||
                result->at("stderr").get<std::string>().find("FINISH_EARLY_STDERR") == std::string::npos)
                throw std::runtime_error("Early finish lost status, output, or message: " + result->dump());
        }
        const auto log_path = fs::path(stopped.at("logPath").get<std::string>());
        std::ifstream file(log_path, std::ios::binary);
        const std::string log((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
        file.close();
        if (!fs::exists(log_path) || log.find("FINISH_EARLY_STDOUT") == std::string::npos ||
            log.find("FINISH_EARLY_STDERR") == std::string::npos)
            throw std::runtime_error("Early finish deleted or truncated the command log");
        const auto again = registry.execute({{"operation", "terminal_command"},
                                             {"action", "finish_early"},
                                             {"terminalId", id},
                                             {"message", "Ignored replacement"}});
        if (again.at("status") != "stopped_by_user" ||
            again.at("userMessage") != "User requested a partial result")
            throw std::runtime_error("Duplicate early finish mutated the initial request");
        const auto manager = registry.execute({{"operation", "terminal_manager"}, {"terminalId", id}});
        if (manager.at("commands").at(0).at("status") != "stopped_by_user" ||
            manager.at("commands").at(0).at("userMessage") != "User requested a partial result")
            throw std::runtime_error("TerminalManager lost stopped_by_user history");

        // In-flight PTYs and already completed pipes are invalid targets.
        const auto pty = run(true, "set /p ANSWER=PTY_WAITING? & echo PTY_DONE");
        expect_error({{"operation", "terminal_command"},
                      {"action", "finish_early"},
                      {"terminalId", pty.at("terminalId")}},
                     "validation_error");
        registry.execute(
            {{"operation", "terminal_command"}, {"action", "kill"}, {"terminalId", pty.at("terminalId")}});
        const auto completed = run(false, "echo ALREADY_COMPLETED");
        (void)await(completed);
        expect_error({{"operation", "terminal_command"},
                      {"action", "finish_early"},
                      {"terminalId", completed.at("terminalId")}},
                     "state_error");
        const auto not_string =
            run(false, "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20");
        expect_error({{"operation", "terminal_command"},
                      {"action", "finish_early"},
                      {"terminalId", not_string.at("terminalId")},
                      {"message", 123}},
                     "validation_error");
        registry.execute({{"operation", "terminal_command"},
                          {"action", "kill"},
                          {"terminalId", not_string.at("terminalId")}});
        auto projected = json{
            {"batch", true}, {"pty", false}, {"status", "completed"}, {"commands", json::array({awaited})}};
        sessions_v2::detail::format_terminal_result_for_model("TerminalRun", projected);
        if (projected.at("modelText")
                .get<std::string>()
                .find("status: stopped_by_user\nuserMessage: User requested a partial result\nexitCode: "
                      "null\n") == std::string::npos)
            throw std::runtime_error("Model projection omitted early-finish status or user message");
        registry.shutdown();
        std::cout << "TERMINAL_FINISH_EARLY_PASS: native stop, full status/output/log, await wake, "
                     "idempotency, PTY and completion races\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "TERMINAL_FINISH_EARLY_FAIL: " << e.what() << '\n';
        return 1;
    }
}
