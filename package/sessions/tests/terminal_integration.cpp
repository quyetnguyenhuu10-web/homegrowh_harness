#include <tool/tool_call.h>
#include <tool/tool_worker.h>
#include <error/error.h>
#include <terminal>
#include <sandbox>

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <system_error>
#include <thread>

namespace
{
    sandbox::config permission(const std::filesystem::path& path, sandbox::filesystem_access access)
    {
        auto result = sandbox::apply_access(path, access, false, sandbox::registry_mode::reconcile);
        if (result.error)
            throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(
                std::move(*result.error)));
        return std::move(result.value->filesystem);
    }

    nlohmann::json call(const std::string& id, const std::string& name, const nlohmann::json& args)
    {
        return { {"id", id}, {"type", "function"},
            {"function", {{"name", name}, {"arguments", args.dump()}}} };
    }

    nlohmann::json result_item(const nlohmann::json& packet)
    {
        const auto& message = packet.at("result");
        const auto content = nlohmann::json::parse(message.at("content").get<std::string>());
        return content.at("results").at(0);
    }

    nlohmann::json observe_ready(const std::string& terminal_id)
    {
        // Only the integration test observes eventual asynchronous startup.
        // Terminal and Session implementations do NOT retry or impose an
        // additional tool result timeout.
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
        while (std::chrono::steady_clock::now() < deadline)
        {
            try { return terminal::request(terminal_id, {{"action", "status"}}); }
            catch (const std::system_error& error)
            {
                if (error.code().value() != 2 && error.code().value() != 231)
                    throw;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        throw std::runtime_error("Terminal IPC did not become observable in test window");
    }
}

int main(int argc, char** argv)
{
    if (argc != 8)
    {
        std::cerr << "Usage: sessions_terminal_integration <workspace> <runtime.exe> <settings.toml> <definitions.json> <detached_fixture.exe> <pty_fixture.exe> <terminal_worker_probe.exe>\n";
        return 2;
    }
    try
    {
        const std::filesystem::path workspace(argv[1]);
        const std::filesystem::path runtime(argv[2]);
        const std::filesystem::path settings(argv[3]);
        std::ifstream config_input(settings);
        std::string line;
        std::string configured_history;
        while (std::getline(config_input, line))
        {
            if (line.find("terminal_history_file") == std::string::npos) continue;
            const auto first = line.find('"');
            const auto last = line.find('"', first == std::string::npos ? first : first + 1);
            if (first != std::string::npos && last != std::string::npos)
                configured_history = line.substr(first + 1, last - first - 1);
            break;
        }
        if (configured_history.empty())
            throw std::runtime_error("Test requires runtime.terminal_history_file.path");
        const auto history_path = std::filesystem::u8path(configured_history);
        const auto old_history_size = std::filesystem::file_size(history_path);
        const std::filesystem::path worker_probe(argv[7]);
        std::ifstream definitions_stream(argv[4]);
        if (!definitions_stream) throw std::runtime_error("Could not load definitions");
        const auto definitions = nlohmann::json::parse(definitions_stream);

        const auto sample = std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count());
        const auto test_runtime_dir = workspace / ("hh_terminal_runtime_" + sample);
        const auto test_runtime_hint = test_runtime_dir / "tool_runtime.exe";
        std::filesystem::create_directory(test_runtime_dir);
        std::filesystem::copy_file(worker_probe, test_runtime_dir / "terminal_session.exe");

        sandbox::process_request request;
        request.executable = runtime;
        request.working_directory = workspace;
        request.config = permission(workspace, sandbox::filesystem_access::read_write);
        request.runtime_config = permission(runtime.parent_path(), sandbox::filesystem_access::read_only);
        auto merged = request.runtime_config.merge(permission(settings.parent_path(), sandbox::filesystem_access::read_only));
        if (merged.error)
            throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(
                std::move(*merged.error)));
        request.stdin_data = nlohmann::json{
            {"mode", "stream"}, {"version", 1},
            {"settings_path", settings.string()}, {"tool_definitions", definitions}
        }.dump() + "\n";
        request.timeout = std::chrono::seconds(50);
        const auto workspace_config = request.config;
        const auto runtime_config = request.runtime_config;
        const auto network_access = request.network;
        std::string terminal_id;
        std::string interactive_id;

        {
            sessions::detail::ToolWorker worker(std::move(request));
            auto started = worker.execute(call("terminal-run", "TerminalRun", {
                {"shell", "auto"}, {"command", "echo TERMINAL_INITIAL_COMMAND_OK"}
            }), 18000);
            auto internal_item = result_item(started);
            if (!internal_item.at("ok") || internal_item.at("value").at("operation") != "terminal_run")
                throw std::runtime_error("Native tool runtime did not prepare the Terminal request");

            sessions::detail::finish_terminal_launch(started, workspace_config,
                runtime_config, test_runtime_hint, network_access, {}, settings);
            auto item = result_item(started);
            if (!item.at("ok") || !item.at("value").at("pid").is_number_unsigned()
                || item.at("value").at("interactive") != true)
                throw std::runtime_error("Session could not finalize detached process: " + item.dump());
            terminal_id = item.at("value").at("terminalId").get<std::string>();
            auto denied = worker.execute(call("terminal-invalid", "TerminalRun", {
                {"command", "echo READY"}, {"executable", "forbidden.exe"}
            }), 18000);
            if (result_item(denied).at("ok") != false)
                throw std::runtime_error("Invalid Terminal arguments were accepted");
            sessions::detail::finish_terminal_launch(denied, workspace_config,
                runtime_config, test_runtime_hint, network_access, {}, settings);

            auto interactive = worker.execute(call("terminal-interactive", "TerminalRun", {
                {"command", "Write-Output ('TERMINAL' + '_FIRST_RUN_OK')"},
#if defined(_WIN32)
                {"shell", "powershell"}
#else
                {"shell", "auto"}
#endif
            }), 18000);
            sessions::detail::finish_terminal_launch(interactive, workspace_config,
                runtime_config, test_runtime_hint, network_access, {}, settings);
            const auto live_item = result_item(interactive);
            if (!live_item.at("ok") || live_item.at("value").at("interactive") != true)
                throw std::runtime_error("Interactive Terminal.run failed: " + live_item.dump());
            interactive_id = live_item.at("value").at("terminalId").get<std::string>();
            worker.finish();
        }

        // The agent ToolWorker has already ended. A new caller must be able
        // to interact with the same terminal through independent local IPC.
        {
            const auto response = observe_ready(terminal_id);
            if (response.at("ok") != true || !response.at("value").contains("pid"))
                throw std::runtime_error("Terminal.status did not survive the tool worker");
        }
        {
            const auto response = terminal::request(terminal_id, {{"action", "read"}, {"cursor", 0}});
            if (response.at("ok") != true || !response.at("value").contains("cursor")
                || !response.at("value").contains("ansiOutput"))
                throw std::runtime_error("Terminal.read response is invalid");
        }
        {
            if (terminal::request(terminal_id, {{"action", "kill"}}).at("ok") != true)
                throw std::runtime_error("Terminal.kill failed");
        }

        // The persistent allowed shell accepts commands after ToolWorker closure.
        if (observe_ready(interactive_id).at("ok") != true)
            throw std::runtime_error("Interactive Terminal worker did not become ready");
        bool ready = false;
        std::uint64_t cursor = 0;
        std::string captured_output;
        const auto output_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
        while (!ready && std::chrono::steady_clock::now() < output_deadline)
        {
            // Only the test polls; terminal::request(read) itself is one
            // immediate snapshot, with no hidden retry or independent timeout.
            const auto response = terminal::request(interactive_id,
                {{"action", "read"}, {"cursor", cursor}});
            if (response.at("ok") != true) throw std::runtime_error("Terminal.read failed");
            const auto& value = response.at("value");
            cursor = value.at("cursor").get<std::uint64_t>();
            captured_output += value.at("output").get<std::string>();
            ready = captured_output.find("TERMINAL_FIRST_RUN_OK") != std::string::npos;
            if (!ready) std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        if (!ready) throw std::runtime_error("Terminal.run initial command did not execute: " + captured_output);
        // Windows PowerShell 5.1 cannot reliably import PSReadLine inside the
        // sandbox. Its Terminal worker must append the accepted command to the
        // configured repository history without invoking PSReadLine.
        if (captured_output.find("Error reading or writing history file") != std::string::npos)
            throw std::runtime_error("PowerShell attempted an inaccessible history file: " + captured_output);
        if (std::filesystem::file_size(history_path) <= old_history_size)
            throw std::runtime_error("Terminal worker did not append any commands to configured repo history: " + captured_output);
        std::cout << "REPO_HISTORY_CONFIRMED=" << history_path.string() << '\n';
        {
            const auto response = terminal::request(interactive_id,
                {{"action", "write"}, {"command", "echo TERMINAL_PTY_RECEIVED:INTERACTIVE_OK"},
                    {"stopBefore", false}});
            if (response.at("ok") != true) throw std::runtime_error("Terminal.write failed");
        }
        bool output_received = false;
        const auto reply_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
        while (!output_received && std::chrono::steady_clock::now() < reply_deadline)
        {
            const auto response = terminal::request(interactive_id,
                {{"action", "read"}, {"cursor", cursor}});
            if (response.at("ok") != true) throw std::runtime_error("Terminal.read failed");
            const auto& value = response.at("value");
            cursor = value.at("cursor").get<std::uint64_t>();
            captured_output += value.at("output").get<std::string>();
            output_received = captured_output.find("TERMINAL_PTY_RECEIVED:INTERACTIVE_OK") != std::string::npos;
            if (!output_received) std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        if (!output_received) throw std::runtime_error("PTY input was not received: " + captured_output);

        // Every write submits a command and adds Enter automatically.
        {
            const auto response = terminal::request(interactive_id, {
                {"action", "write"}, {"command", "Write-Output ('TERMINAL' + '_OPTION_ENTER_OK')"},
                {"stopBefore", false}
            });
            if (response.at("ok") != true) throw std::runtime_error("Terminal.write enter failed");
            if (response.at("value").at("bytes") != std::string("Write-Output ('TERMINAL' + '_OPTION_ENTER_OK')").size())
                throw std::runtime_error("Terminal.write bytes must count only text");
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
            while (captured_output.find("TERMINAL_OPTION_ENTER_OK") == std::string::npos
                && std::chrono::steady_clock::now() < deadline)
            {
                const auto read = terminal::request(interactive_id,
                    {{"action", "read"}, {"cursor", cursor}});
                if (read.at("ok") != true) throw std::runtime_error("Terminal.read after enter failed");
                cursor = read.at("value").at("cursor").get<std::uint64_t>();
                captured_output += read.at("value").at("output").get<std::string>();
                std::this_thread::sleep_for(std::chrono::milliseconds(40));
            }
            if (captured_output.find("TERMINAL_OPTION_ENTER_OK") == std::string::npos)
                throw std::runtime_error("enter=true did not submit command: " + captured_output);
        }

        // stopBefore interrupts foreground input before writing the new command.
        {
            const auto resumed = terminal::request(interactive_id, {
                {"action", "write"}, {"command", "Write-Output ('TERMINAL' + '_CTRL_C_OK')"},
                {"stopBefore", true}
            });
            if (resumed.at("ok") != true) throw std::runtime_error("Terminal ctrlC write failed");
            if (resumed.at("value").at("stoppedBefore") != true)
                throw std::runtime_error("Terminal ctrlC write acknowledgement is incorrect");
            // A Ctrl+C request is fire-and-forget. It can interrupt the shell,
            // so never require the subsequent command to execute successfully.
        }

        // Explicitly opted-in manual GUI probe. This sends PowerShell input
        // exclusively through the sandboxed Terminal PTY, never through the host.
        const char* gui_probe = std::getenv("HH_TERMINAL_GUI_PROBE");
        if (gui_probe != nullptr && std::string_view(gui_probe) == "1")
        {
            const std::string command =
                "try { $p = Start-Process -FilePath 'pwsh.exe' -ArgumentList '-NoExit' -PassThru -ErrorAction Stop; "
                "Write-Output ('GUI_SPAWN_PID=' + $p.Id) } catch { "
                "Write-Output ('GUI_SPAWN_ERROR=' + $_.Exception.Message) }; "
                "Write-Output ('GUI_PROBE_' + 'FINISHED')";
            const auto wrote = terminal::request(interactive_id, {{"action", "write"}, {"command", command}});
            if (wrote.at("ok") != true)
                throw std::runtime_error("GUI Terminal.write failed: " + wrote.dump());
            std::string observed;
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(12);
            while (std::chrono::steady_clock::now() < deadline)
            {
                const auto response = terminal::request(interactive_id,
                    {{"action", "read"}, {"cursor", cursor}});
                if (response.at("ok") != true)
                    throw std::runtime_error("GUI Terminal.read failed: " + response.dump());
                const auto& value = response.at("value");
                cursor = value.at("cursor").get<std::uint64_t>();
                observed += value.at("output").get<std::string>();
                if (observed.find("GUI_SPAWN_PID=") != std::string::npos
                    || observed.find("GUI_SPAWN_ERROR=") != std::string::npos)
                {
                    if (observed.find("GUI_PROBE_FINISHED") != std::string::npos) break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(70));
            }
            std::cout << "GUI_PROBE_TERMINAL_OUTPUT=" << nlohmann::json(observed).dump() << '\n';
        }
        if (terminal::request(interactive_id, {{"action", "resize"},
            {"columns", 100}, {"rows", 28}}).at("ok") != true)
            throw std::runtime_error("Terminal.resize failed");
        if (terminal::request(interactive_id, {{"action", "kill"}}).at("value").at("killed") != true)
            throw std::runtime_error("Interactive Terminal.kill failed");

        std::error_code ignored;
        std::filesystem::remove_all(test_runtime_dir, ignored);
        std::cout << "Terminal run, status, write, read, resize, kill PASS across Session closure\n";
        return 0;
    }
    catch (...)
    {
        std::cerr << nlohmann::json(sessions::detail::exception_error(
            "terminal_integration", std::current_exception())).dump(2) << '\n';
        return 1;
    }
}
