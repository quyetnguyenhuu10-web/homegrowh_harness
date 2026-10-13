#include <tool/terminal/broker.h>
#include <error/error.h>
#include <ipc>
#include <Windows.h>
#include <iostream>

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
            auto connected = ipc::connect("hh-terminal-v2-" + owner);
            if (connected.error) return 3;
            json request{{"version", 1}, {"owner_id", owner},
                {"workspace", workspace.string()}, {"runtime_path", runtime_file.string()},
                {"timeout_ms", 10000}, {"network", "none"},
                {"plan", {{"operation", "terminal_shutdown"}}}};
            auto written = ipc::write(connected.value, json::to_cbor(request));
            if (written.error) return 4;
            auto reply = ipc::read(connected.value);
            if (reply.error || reply.closed) return 5;
            auto packet = json::from_cbor(reply.data);
            std::cout << packet.dump() << std::endl;
            return packet.value("ok", false) ? 0 : 6;
        }
        auto runtime = load_runtime_requirements(runtime_file);
        TerminalBroker broker(workspace, runtime, 10000, owner);
        json plan;
        std::string tool = "TerminalList";
        if (mode == "start") {
            tool = "TerminalRun";
            plan = {{"operation", "terminal_run"}, {"executable", "cmd.exe"},
                {"working_directory", workspace.string()}, {"arguments", json::array({"/d", "/q"})},
                {"columns", 90}, {"rows", 24},
                {"command", "echo RESIDENT_READY"}};
        } else if (mode == "list") {
            plan = {{"operation", "terminal_list"}};
        } else if ((mode == "status" || mode == "kill" || mode == "read") && argc >= 6) {
            tool = mode == "kill" ? "TerminalKill" : mode == "read" ? "TerminalRead" : "TerminalStatus";
            plan = {{"operation", "terminal_command"}, {"action", mode},
                {"terminalId", argv[5]}};
            if (mode == "read") {
                plan["cursor"] = 0;
                plan["limit"] = 65536;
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
