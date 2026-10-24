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
    if (argc < 5) return 2;
    try {
        const std::string mode = argv[1], owner = argv[2];
        const auto workspace = std::filesystem::canonical(std::filesystem::u8path(argv[3]));
        const auto runtime_file = std::filesystem::canonical(std::filesystem::u8path(argv[4]));
        if (mode == "cleanup") {
            const std::string address = "terminal." + owner;
            auto connected = message_hub::Client::connect(R"(\\.\pipe\hh-terminal-v2-)" + owner);
            if (!connected.ok()) return 3;
            auto client = std::move(*connected.value);
            const std::string request_id = "probe." + std::to_string(GetCurrentProcessId());
            const std::string reply_address = address + ".reply." + request_id;
            auto handle = client->register_address(reply_address);
            if (!handle.ok()) return 4;
            json request{{"version", 1}, {"owner_id", owner},
                {"workspace", workspace.string()}, {"runtime_path", runtime_file.string()},
                {"conversation_db_path", (workspace / "conversation-data" / owner).string()},
                {"timeout_ms", 10000}, {"network", "none"},
                {"plan", {{"operation", "terminal_shutdown"}}},
                {"request_id", request_id}, {"reply_address", reply_address}};
            auto written = client->send(address + ".commands", json::to_cbor(request), reply_address);
            if (!written.ok()) return 4;
            message_hub::Result<message_hub::Message> reply;
            for (;;) {
                reply = client->receive(*handle.value);
                if (!reply.ok()) return 5;
                if (reply.value->kind == message_hub::MessageKind::data) break;
            }
            auto packet = json::from_cbor(reply.value->payload);
            if (packet.value("request_id", std::string{}) != request_id) return 5;
            std::cout << packet.dump() << std::endl;
            return packet.value("ok", false) ? 0 : 6;
        }
        auto runtime = load_runtime_requirements(runtime_file);
        const bool session_timeout = mode == "model_start" || mode == "delayed_start";
        TerminalBroker broker(workspace, runtime,
            session_timeout ? (std::numeric_limits<std::uint32_t>::max)() : 10000, owner,
            workspace / "conversation-data" / owner);
        json plan;
        std::string tool = "TerminalList";
        if (mode == "start" || mode == "model_start" || mode == "delayed_start"
            || mode == "deadline_start" || mode == "pipe_start" || mode == "pipe_ignore_yield") {
            tool = "TerminalRun";
            plan = {{"operation", "terminal_run"}, {"executable", "cmd.exe"},
                {"working_directory", workspace.string()}, {"arguments", json::array({"/d", "/q"})},
                {"columns", 90}, {"rows", 24},
                {"command", "echo RESIDENT_READY"}};
            if (mode == "delayed_start") plan["yield_time_ms"] = 6000;
            if (mode == "deadline_start") {
                plan["yield_time_ms"] = 240;
                plan["command"] = "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 4";
            }
            if (mode == "pipe_start") {
                plan["pty"] = false;
                plan["command"] = "echo REMOTE_PIPE_STDOUT & echo REMOTE_PIPE_STDERR 1>&2";
            }
            if (mode == "pipe_ignore_yield") {
                plan["pty"] = false;
                plan["shell"] = "powershell";
                plan["executable"] = "powershell.exe";
                plan["arguments"] = json::array({"-NoLogo", "-NoProfile"});
                // A model-provided zero wait must not override pipe completion.
                plan["yield_time_ms"] = 0;
                plan["command"] = "Start-Sleep -Milliseconds 850; Write-Output PIPE_YIELD_IGNORED";
            }
        } else if ((mode == "write_fast" || mode == "write_deadline" || mode == "pipe_write"
                || mode == "pipe_write_ignore_yield") && argc >= 6) {
            tool = "TerminalWrite";
            plan = {{"operation", "terminal_command"}, {"action", "write"},
                {"terminalId", argv[5]}, {"stopBefore", true},
                {"command", "echo NATIVE_WRITE_COMPLETED"}};
            if (mode == "write_fast") plan["yield_time_ms"] = 6000;
            if (mode == "write_deadline") {
                plan["yield_time_ms"] = 240;
                plan["command"] = "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 4";
            }
            if (mode == "pipe_write") plan["command"] = "echo REMOTE_PIPE_WRITE";
            if (mode == "pipe_write_ignore_yield") {
                plan["yield_time_ms"] = 1;
                plan["command"] = "powershell.exe -NoProfile -NonInteractive -Command "
                    "Start-Sleep -Milliseconds 850; Write-Output PIPE_WRITE_YIELD_IGNORED";
            }
        } else if (mode == "list") {
            plan = {{"operation", "terminal_list"}};
        } else if ((mode == "status" || mode == "kill" || mode == "close"
                || mode == "manager" || mode == "resize") && argc >= 6) {
            // Resize remains an internal PTY operation, not a model tool.
            tool = mode == "kill" ? "TerminalKill" : mode == "close" ? "TerminalClose"
                : mode == "manager" ? "TerminalManager"
                : mode == "resize" ? "Terminal" : "TerminalStatus";
            plan = {{"operation", mode == "manager" ? "terminal_manager" : "terminal_command"}, {"action", mode},
                {"terminalId", argv[5]}};
            if (mode == "resize") {
                plan["columns"] = 110;
                plan["rows"] = 30;
            }
        } else return 7;
        json content{{"results", json::array({{{"ok", true}, {"value", plan}, {"error", nullptr}}})}};
        json packet{{"tool_call", {{"function", {{"name", tool}}}}},
            {"result", {{"content", content.dump()}}}};
        const auto began = std::chrono::steady_clock::now();
        broker.finish(packet, {}, account_sandbox::network_access::none);
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - began).count();
        const auto item = json::parse(packet.at("result").at("content").get<std::string>()).at("results").at(0);
        if (item.value("ok", false) && tool.starts_with("Terminal")) {
            const auto& value = item.at("value");
            if (!value.contains("modelText") || !value.at("modelText").is_string()
                || value.at("modelText").get_ref<const std::string&>().empty())
                throw std::runtime_error("Terminal tool did not preserve native status plus model text");
            const auto& text = value.at("modelText").get_ref<const std::string&>();
            if (mode == "list" && text.find("terminals: ") != 0)
                throw std::runtime_error("TerminalList was not projected as plain text");
            if (mode == "pipe_start" && (text.find("stdout:\nREMOTE_PIPE_STDOUT") == std::string::npos
                || text.find("stderr:\nREMOTE_PIPE_STDERR") == std::string::npos
                || text.find("exitCode: 0\n") == std::string::npos))
                throw std::runtime_error("TerminalRun omitted pipe output or exit code in model text");
            if (mode == "pipe_write" && text.find("stdout:\nREMOTE_PIPE_WRITE") == std::string::npos)
                throw std::runtime_error("TerminalWrite omitted plain output in model text");
        }
        std::cout << item.dump() << std::endl;
        if (item.value("ok", false) && mode == "delayed_start"
            && (item.at("value").value("running", true) || elapsed >= 6000))
            throw std::runtime_error("Native completion did not wake before its tool-result deadline");
        if (item.value("ok", false) && mode == "write_fast"
            && (item.at("value").value("running", true) || elapsed >= 6000))
            throw std::runtime_error("TerminalWrite did not wake on its native completion signal");
        if (item.value("ok", false) && mode == "deadline_start"
            && (!item.at("value").value("running", false) || elapsed < 200 || elapsed > 3000))
            throw std::runtime_error("Native deadline did not return a running command");
        if (item.value("ok", false) && mode == "write_deadline"
            && (!item.at("value").value("running", false) || elapsed < 200 || elapsed > 3000))
            throw std::runtime_error("TerminalWrite did not return running at its deadline");
        if (item.value("ok", false) && mode == "pipe_start") {
            const auto& value = item.at("value");
            if (value.value("running", true) || value.value("pty", true)
                || value.at("exitCode") != 0
                || value.at("stdout").get<std::string>().find("REMOTE_PIPE_STDOUT") == std::string::npos
                || value.at("stderr").get<std::string>().find("REMOTE_PIPE_STDERR") == std::string::npos
                || elapsed >= 8000)
                throw std::runtime_error("Broker did not return final pipe output: " + value.dump());
        }
        if (item.value("ok", false) && mode == "pipe_write") {
            const auto& value = item.at("value");
            if (value.value("running", true) || value.value("pty", true)
                || value.at("exitCode") != 0
                || value.at("stdout").get<std::string>().find("REMOTE_PIPE_WRITE") == std::string::npos
                || elapsed >= 8000)
                throw std::runtime_error("Broker did not wait for pipe write output: " + value.dump());
        }
        if (item.value("ok", false) && mode == "pipe_ignore_yield"
            && (item.at("value").value("running", true)
                || item.at("value").value("pty", true)
                || item.at("value").at("stdout").get<std::string>().find("PIPE_YIELD_IGNORED")
                    == std::string::npos || elapsed < 700 || elapsed >= 15000))
            throw std::runtime_error("Pipe TerminalRun incorrectly respected yield_time_ms=0");
        if (item.value("ok", false) && mode == "pipe_write_ignore_yield"
            && (item.at("value").value("running", true)
                || item.at("value").value("pty", true)
                || item.at("value").at("stdout").get<std::string>().find("PIPE_WRITE_YIELD_IGNORED")
                    == std::string::npos || elapsed < 700 || elapsed >= 15000))
            throw std::runtime_error("Pipe TerminalWrite incorrectly respected yield_time_ms=1");
        return item.at("ok").get<bool>() ? 0 : 1;
    } catch (...) {
        std::cerr << json(exception_error("resident_probe", std::current_exception())).dump() << std::endl;
        return 8;
    }
}
