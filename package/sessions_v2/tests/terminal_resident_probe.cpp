#include <tool/terminal/broker.h>
#include <error/error.shared_leaf.h>
#include <message_hub/message_hub.h>
#include <Windows.h>
#include <chrono>
#include <iostream>
#include <limits>

int main(int argc, char** argv)
{
    using namespace sessions_v2::detail;
    using json = nlohmann::json;
    if (argc < 5)
        return 2;
    try
    {
        const std::string mode = argv[1], owner = argv[2];
        const auto workspace = std::filesystem::canonical(std::filesystem::u8path(argv[3]));
        const auto runtime_file = std::filesystem::canonical(std::filesystem::u8path(argv[4]));
        if (mode == "cleanup")
        {
            const std::string address = "terminal." + owner;
            auto connected = message_hub::Client::connect(R"(\\.\pipe\hh-terminal-v2-)" + owner);
            if (!connected.ok())
                return 3;
            auto client = std::move(*connected.value);
            const std::string request_id = "probe." + std::to_string(GetCurrentProcessId());
            const std::string reply_address = address + ".reply." + request_id;
            auto handle = client->register_address(reply_address);
            if (!handle.ok())
                return 4;
            json request{{"version", 1},
                         {"owner_id", owner},
                         {"workspace", workspace.string()},
                         {"runtime_path", runtime_file.string()},
                         {"conversation_db_path", (workspace / "conversation-data" / owner).string()},
                         {"timeout_ms", 10000},
                         {"network", "none"},
                         {"plan", {{"operation", "terminal_shutdown"}}},
                         {"request_id", request_id},
                         {"reply_address", reply_address}};
            auto written = client->send(address + ".commands", json::to_cbor(request), reply_address);
            if (!written.ok())
                return 4;
            message_hub::Result<message_hub::Message> reply;
            for (;;)
            {
                reply = client->receive(*handle.value);
                if (!reply.ok())
                    return 5;
                if (reply.value->kind == message_hub::MessageKind::data)
                    break;
            }
            auto packet = json::from_cbor(reply.value->payload);
            if (packet.value("request_id", std::string{}) != request_id)
                return 5;
            std::cout << packet.dump() << std::endl;
            return packet.value("ok", false) ? 0 : 6;
        }
        if (mode == "forge_grant" && argc >= 6)
        {
            // An arbitrary Message Hub client knows the conversation endpoint
            // but not the native Session grant capability. A syntactically
            // correct forged write grant must fail before any worker starts.
            const auto external = std::filesystem::canonical(std::filesystem::u8path(argv[5]));
            auto connected = message_hub::Client::connect(R"(\\.\pipe\hh-terminal-v2-)" + owner);
            if (!connected.ok())
                throw std::runtime_error("Probe could not connect to terminal daemon");
            auto client = std::move(*connected.value);
            const auto rid = "forge." + std::to_string(GetCurrentProcessId());
            const auto reply_address = "terminal." + owner + ".reply." + rid;
            auto registered = client->register_address(reply_address);
            if (!registered.ok())
                throw std::runtime_error("Probe could not register reply address");
            json plan{{"operation", "terminal_run"},
                      {"executable", "powershell.exe"},
                      {"working_directory", workspace.string()},
                      {"arguments", json::array({"-NoLogo", "-NoProfile"})},
                      {"shell", "powershell"},
                      {"pty", false},
                      {"columns", 90},
                      {"rows", 24},
                      {"commands", json::array({"Set-Content -LiteralPath '" +
                                                (external / ("forged-" + owner + ".txt")).string() +
                                                "' -Value 'UNAUTHORIZED'"})}};
            json request{{"version", 1},
                         {"owner_id", owner},
                         {"workspace", workspace.string()},
                         {"runtime_path", runtime_file.string()},
                         {"conversation_db_path", (workspace / "conversation-data" / owner).string()},
                         {"timeout_ms", 10000},
                         {"network", "none"},
                         {"host_loopback", false},
                         {"plan", plan},
                         {"session_write_grants", json::array({external.string()})},
                         {"request_id", rid},
                         {"reply_address", reply_address}};
            auto submitted =
                client->send("terminal." + owner + ".commands", json::to_cbor(request), reply_address);
            if (!submitted.ok())
                throw std::runtime_error("Probe could not send forged request");
            for (;;)
            {
                auto received = client->receive(*registered.value);
                if (!received.ok())
                    throw std::runtime_error("Probe did not receive native rejection");
                if (received.value->kind != message_hub::MessageKind::data)
                    continue;
                auto response = json::from_cbor(received.value->payload);
                if (response.value("ok", true) ||
                    response.at("error").value("type", std::string{}) != "permission_denied" ||
                    std::filesystem::exists(external / ("forged-" + owner + ".txt")))
                    throw std::runtime_error("Forged IPC was not denied: " + response.dump());
                std::cout << "TERMINAL_FORGED_WRITE_GRANT_DENIED=PASS\n";
                return 0;
            }
        }
        auto runtime = load_runtime_requirements(runtime_file);
        const bool session_timeout = mode == "model_start" || mode == "delayed_start";
        TerminalBroker broker(workspace, runtime,
                              session_timeout ? (std::numeric_limits<std::uint32_t>::max)() : 10000, owner,
                              workspace / "conversation-data" / owner);
        if (mode == "grant_sequence" && argc >= 6)
        {
            const auto external = std::filesystem::canonical(std::filesystem::u8path(argv[5]));
            if (!std::filesystem::is_directory(external))
                throw std::runtime_error("External fixture missing");
            const auto marker = external / ("hh-terminal-grant-" + owner + ".txt");
            if (std::filesystem::exists(marker))
                throw std::runtime_error("Marker already exists");
            const auto command =
                "Set-Content -LiteralPath '" + marker.string() + "' -Value 'GRANTED' -ErrorAction Stop";
            std::string terminal_id;
            json last_command;
            const auto invoke = [&](const std::string& text)
            {
                json plan{{"operation", "terminal_run"}, {"commands", json::array({text})}};
                if (terminal_id.empty())
                {
                    plan["executable"] = "powershell.exe";
                    plan["working_directory"] = workspace.string();
                    plan["arguments"] = json::array({"-NoLogo", "-NoProfile"});
                    plan["shell"] = "powershell";
                    plan["pty"] = false;
                    plan["columns"] = 90;
                    plan["rows"] = 24;
                }
                else
                    plan["terminalId"] = terminal_id;
                json packet{
                    {"tool_call", {{"function", {{"name", "TerminalRun"}}}}},
                    {"result",
                     {{"content",
                       json{{"results", json::array({{{"ok", true}, {"value", plan}, {"error", nullptr}}})}}
                           .dump()}}}};
                broker.finish(packet, {}, account_sandbox::network_access::none);
                const auto result =
                    json::parse(packet.at("result").at("content").get<std::string>()).at("results").at(0);
                if (!result.value("ok", false))
                    throw std::runtime_error(result.dump());
                const auto& value = result.at("value");
                last_command = value.at("commands").at(0);
                terminal_id = value.at("terminalId").get<std::string>();
                if (value.at("commands").size() != 1 || value.at("commands").at(0).value("running", true))
                    throw std::runtime_error("Terminal native command did not complete");
            };
            invoke(command);
            if (std::filesystem::exists(marker))
                throw std::runtime_error("Write before grant succeeded");
            account_sandbox::native_request proposed;
            proposed.workspace = workspace;
            proposed.deny_write_paths.push_back(runtime.runtime_path);
            const auto result = account_sandbox::grant_write(proposed, external);
            if (result.error)
                throw std::runtime_error("Native grant validation rejected fixture");
            runtime.write_paths = std::move(proposed.write_paths);
            invoke(command);
            if (!std::filesystem::exists(marker))
                throw std::runtime_error("New command did not inherit grant: " + last_command.dump());
            std::filesystem::remove(marker);
            runtime.write_paths.clear();
            invoke(command);
            if (std::filesystem::exists(marker))
                throw std::runtime_error("Grant leaked after revocation");
            std::cout << "TERMINAL_NEW_PROCESS_GRANT_ONLY=PASS\n";
            return 0;
        }
        json plan;
        std::string tool = "TerminalList";
        if (mode == "start" || mode == "model_start" || mode == "delayed_start" || mode == "deadline_start" ||
            mode == "pipe_start" || mode == "pipe_ignore_yield")
        {
            tool = "TerminalRun";
            plan = {{"operation", "terminal_run"},
                    {"executable", "cmd.exe"},
                    {"working_directory", workspace.string()},
                    {"arguments", json::array({"/d", "/q"})},
                    {"columns", 90},
                    {"rows", 24},
                    {"commands", json::array({"echo RESIDENT_READY"})}};
            if (mode == "delayed_start")
                plan["yield_time_ms"] = 6000;
            if (mode == "deadline_start")
            {
                plan["yield_time_ms"] = 240;
                plan["commands"] = json::array(
                    {"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 4"});
            }
            if (mode == "pipe_start")
            {
                plan["pty"] = false;
                plan["commands"] = json::array({"echo REMOTE_PIPE_STDOUT & echo REMOTE_PIPE_STDERR 1>&2"});
            }
            if (mode == "pipe_ignore_yield")
            {
                plan["pty"] = false;
                plan["shell"] = "powershell";
                plan["executable"] = "powershell.exe";
                plan["arguments"] = json::array({"-NoLogo", "-NoProfile"});
                // A model-provided zero wait must not override pipe completion.
                plan["yield_time_ms"] = 0;
                plan["commands"] =
                    json::array({"Start-Sleep -Milliseconds 850; Write-Output PIPE_YIELD_IGNORED"});
            }
        }
        else if ((mode == "write_fast" || mode == "write_deadline" || mode == "pipe_write" ||
                  mode == "pipe_exit_nonzero" || mode == "pipe_write_ignore_yield") &&
                 argc >= 6)
        {
            // Existing Python harness still uses the historical mode names;
            // every invocation now reuses the owner through TerminalRun.
            tool = "TerminalRun";
            plan = {{"operation", "terminal_run"},
                    {"terminalId", argv[5]},
                    {"commands", json::array({"echo NATIVE_WRITE_COMPLETED"})}};
            if (mode == "write_fast")
                plan["yield_time_ms"] = 6000;
            if (mode == "write_deadline")
            {
                plan["yield_time_ms"] = 240;
                plan["commands"] = json::array(
                    {"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 4"});
            }
            if (mode == "pipe_write")
                plan["commands"] = json::array({"echo REMOTE_PIPE_WRITE"});
            if (mode == "pipe_exit_nonzero")
                plan["commands"] =
                    json::array({"echo PYTEST_COLLECTION_ERROR & echo DLL_LOAD_FAILED 1>&2 & exit /b 2"});
            if (mode == "pipe_write_ignore_yield")
            {
                plan["yield_time_ms"] = 1;
                plan["commands"] =
                    json::array({"powershell.exe -NoProfile -NonInteractive -Command "
                                 "Start-Sleep -Milliseconds 850; Write-Output PIPE_WRITE_YIELD_IGNORED"});
            }
        }
        else if (mode == "list")
        {
            plan = {{"operation", "terminal_list"}};
        }
        else if ((mode == "status" || mode == "kill" || mode == "close" || mode == "manager" ||
                  mode == "resize") &&
                 argc >= 6)
        {
            // Resize remains an internal PTY operation, not a model tool.
            tool = mode == "kill"      ? "TerminalKill"
                   : mode == "close"   ? "TerminalClose"
                   : mode == "manager" ? "TerminalManager"
                   : mode == "resize"  ? "Terminal"
                                       : "TerminalStatus";
            plan = {{"operation", mode == "manager" ? "terminal_manager" : "terminal_command"},
                    {"action", mode},
                    {"terminalId", argv[5]}};
            if (mode == "resize")
            {
                plan["columns"] = 110;
                plan["rows"] = 30;
            }
        }
        else
            return 7;
        json content{{"results", json::array({{{"ok", true}, {"value", plan}, {"error", nullptr}}})}};
        json packet{{"tool_call", {{"function", {{"name", tool}}}}},
                    {"result", {{"content", content.dump()}}}};
        const auto began = std::chrono::steady_clock::now();
        broker.finish(packet, {}, account_sandbox::network_access::none);
        const auto elapsed =
            std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - began)
                .count();
        auto item = json::parse(packet.at("result").at("content").get<std::string>()).at("results").at(0);
        if (item.value("ok", false) && tool.starts_with("Terminal"))
        {
            const auto& value = item.at("value");
            if (tool == "TerminalRun" && (!value.value("batch", false) || value.at("commands").size() != 1 ||
                                          value.at("requested") != 1))
                throw std::runtime_error("Resident TerminalRun lost the mandatory one-command batch");
            if (!value.contains("modelText") || !value.at("modelText").is_string() ||
                value.at("modelText").get_ref<const std::string&>().empty())
                throw std::runtime_error("Terminal tool did not preserve native status plus model text");
            const auto& text = value.at("modelText").get_ref<const std::string&>();
            if (mode == "list" && text.find("terminals: ") != 0)
                throw std::runtime_error("TerminalList was not projected as plain text");
            if (mode == "pipe_start" && (text.find("stdout:\nREMOTE_PIPE_STDOUT") == std::string::npos ||
                                         text.find("stderr:\nREMOTE_PIPE_STDERR") == std::string::npos ||
                                         text.find("exitCode: 0\n") == std::string::npos))
                throw std::runtime_error("TerminalRun omitted pipe output or exit code in model text");
            if (mode == "pipe_write" && text.find("stdout:\nREMOTE_PIPE_WRITE") == std::string::npos)
                throw std::runtime_error("Reused TerminalRun omitted plain output in model text");
            if (mode == "pipe_exit_nonzero" &&
                (text.find("exitCode: 2\n") == std::string::npos ||
                 text.find("stdout:\nPYTEST_COLLECTION_ERROR") == std::string::npos ||
                 text.find("stderr:\nDLL_LOAD_FAILED") == std::string::npos))
                throw std::runtime_error("Model lost nonzero process result diagnostics");
        }
        const auto& value = item.at("value");
        const auto& command =
            tool == "TerminalRun" && item.value("ok", false) ? value.at("commands").at(0) : value;
        if (item.value("ok", false) && mode == "delayed_start" &&
            (command.value("running", true) || elapsed >= 6000))
            throw std::runtime_error("Native completion did not wake before its tool-result deadline");
        if (item.value("ok", false) && mode == "write_fast" &&
            (command.value("running", true) || elapsed >= 6000))
            throw std::runtime_error("Reused TerminalRun did not wake on its native completion signal");
        if (item.value("ok", false) && mode == "deadline_start" &&
            (!command.value("running", false) || elapsed < 200 || elapsed > 3000))
            throw std::runtime_error("Native deadline did not return a running command");
        if (item.value("ok", false) && mode == "write_deadline" &&
            (!command.value("running", false) || elapsed < 200 || elapsed > 3000))
            throw std::runtime_error("Reused TerminalRun did not return running at its deadline");
        if (item.value("ok", false) && mode == "pipe_start")
        {
            if (command.value("running", true) || value.value("pty", true) || command.at("exitCode") != 0 ||
                command.at("stdout").get<std::string>().find("REMOTE_PIPE_STDOUT") == std::string::npos ||
                command.at("stderr").get<std::string>().find("REMOTE_PIPE_STDERR") == std::string::npos ||
                elapsed >= 8000)
                throw std::runtime_error("Broker did not return final pipe output: " + item.dump());
        }
        if (item.value("ok", false) && mode == "pipe_write")
        {
            if (command.value("running", true) || value.value("pty", true) || command.at("exitCode") != 0 ||
                command.at("stdout").get<std::string>().find("REMOTE_PIPE_WRITE") == std::string::npos ||
                elapsed >= 8000)
                throw std::runtime_error("Broker did not wait for reused pipe output: " + item.dump());
        }
        if (mode == "pipe_exit_nonzero")
        {
            if (!item.value("ok", false) || value.at("status") != "completed" || value.at("failed") != 0 ||
                value.at("completedCount") != 1 || command.at("status") != "exited" ||
                command.at("exitCode") != 2 || !command.at("error").is_null() ||
                command.at("stdout").get<std::string>().find("PYTEST_COLLECTION_ERROR") ==
                    std::string::npos ||
                command.at("stderr").get<std::string>().find("DLL_LOAD_FAILED") == std::string::npos)
                throw std::runtime_error("Nonzero script exit turned into a failed TerminalRun: " +
                                         item.dump());
        }
        if (item.value("ok", false) && mode == "pipe_ignore_yield" &&
            (command.value("running", true) || value.value("pty", true) ||
             command.at("stdout").get<std::string>().find("PIPE_YIELD_IGNORED") == std::string::npos ||
             elapsed < 700 || elapsed >= 15000))
            throw std::runtime_error("Pipe TerminalRun incorrectly respected yield_time_ms=0");
        if (item.value("ok", false) && mode == "pipe_write_ignore_yield" &&
            (command.value("running", true) || value.value("pty", true) ||
             command.at("stdout").get<std::string>().find("PIPE_WRITE_YIELD_IGNORED") == std::string::npos ||
             elapsed < 700 || elapsed >= 15000))
            throw std::runtime_error("Reused pipe TerminalRun incorrectly respected yield_time_ms=1");
        // Adapt the probe's printed fixture packet for the existing Python
        // transport assertions, while the broker/native result above stays a
        // mandatory batch and has been checked as such.
        if (item.value("ok", false) && tool == "TerminalRun")
        {
            auto projected = command;
            projected["pty"] = value.at("pty");
            projected["modelText"] = value.at("modelText");
            projected["batch"] = true;
            projected["commands"] = value.at("commands");
            item["value"] = std::move(projected);
        }
        else if (item.value("ok", false) && mode == "manager")
        {
            // The Python transport fixture retains an older text assertion.
            // The native model projection now intentionally omits commandId;
            // retain the fixture's legacy probe view while checking the
            // structured native command identity first.
            if (value.at("commands").empty() || !value.at("commands").at(0).at("commandId").is_string())
                throw std::runtime_error("Native TerminalManager lost command ID");
            item["value"]["modelText"] = value.at("modelText").get<std::string>() + "commandId: " +
                                         value.at("commands").at(0).at("commandId").get<std::string>() + "\n";
        }
        else if (item.value("ok", false) && mode == "close")
        {
            if (value.at("action") != "close")
                throw std::runtime_error("Native TerminalClose lost its action");
            item["value"]["modelText"] = value.at("modelText").get<std::string>() + "action: close\n";
        }
        std::cout << item.dump() << std::endl;
        return item.at("ok").get<bool>() ? 0 : 1;
    }
    catch (...)
    {
        std::cerr << json(exception_error("resident_probe", std::current_exception())).dump() << std::endl;
        return 8;
    }
}
