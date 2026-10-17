#include <tool/terminal/broker.h>
#include <error/error.shared_leaf.h>
#include <message_hub/message_hub.h>
#include <Windows.h>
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
        const bool session_timeout = mode == "model_start";
        TerminalBroker broker(workspace, runtime,
            session_timeout ? (std::numeric_limits<std::uint32_t>::max)() : 10000, owner,
            workspace / "conversation-data" / owner);
        json plan;
        std::string tool = "TerminalList";
        if (mode == "start" || mode == "model_start") {
            tool = "TerminalRun";
            plan = {{"operation", "terminal_run"}, {"executable", "cmd.exe"},
                {"working_directory", workspace.string()}, {"arguments", json::array({"/d", "/q"})},
                {"columns", 90}, {"rows", 24},
                {"command", "echo RESIDENT_READY"}};
        } else if (mode == "list") {
            plan = {{"operation", "terminal_list"}};
        } else if ((mode == "status" || mode == "kill" || mode == "manager" || mode == "resize") && argc >= 6) {
            // Resize remains an internal PTY operation, not a model tool.
            tool = mode == "kill" ? "TerminalKill" : mode == "manager" ? "TerminalManager"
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
        broker.finish(packet, {}, account_sandbox::network_access::none);
        const auto item = json::parse(packet.at("result").at("content").get<std::string>()).at("results").at(0);
        std::cout << item.dump() << std::endl;
        return item.at("ok").get<bool>() ? 0 : 1;
    } catch (...) {
        std::cerr << json(exception_error("resident_probe", std::current_exception())).dump() << std::endl;
        return 8;
    }
}
