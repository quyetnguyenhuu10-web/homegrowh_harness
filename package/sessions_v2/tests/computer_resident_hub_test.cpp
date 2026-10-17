#include "../src/tool/computer_resident.h"

#include <nlohmann/json.hpp>

#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    void require(bool value, const char* message)
    {
        if (!value) throw std::runtime_error(message);
    }

    nlohmann::json call(std::string name, std::string id, std::string arguments)
    {
        return {{"id", std::move(id)}, {"type", "function"},
            {"function", {{"name", std::move(name)}, {"arguments", std::move(arguments)}}}};
    }
}

int main(int argc, char** argv)
{
    try
    {
        if (argc != 2) throw std::runtime_error("expected isolated Computer Use Hub fixture path");
        sessions_v2::detail::ComputerResident resident(
            std::filesystem::u8path(argv[1]), std::filesystem::current_path());
        require(resident.running(), "resident failed to start its Message Hub");

        // Never register an active GUI session or send input to the user's desktop.
        // The native result must still preserve a correlated Computer Use error.
        const auto scan = resident.execute(call("ComputerScanWindows", "hub-scan", "{}"), 6000, {});
        require(scan.at("command_id") == 1, "Computer Use command ID is wrong");
        require(scan.at("result").at("tool_call_id") == "hub-scan", "Hub response lost tool call ID");
        const auto body = nlohmann::json::parse(scan.at("result").at("content").get<std::string>());
        require(body.at("tool") == "ComputerScanWindows", "Hub reply changed tool name");
        require(body.at("results").at(0).at("error").at("type") == "session_inactive",
            "native inactive-session error was lost over Message Hub");

        const auto cancel = resident.execute(call("ComputerCancelSession", "hub-cancel", "{}"), 6000, {});
        require(cancel.at("command_id") == 2, "second command has stale correlation");
        const auto ended = nlohmann::json::parse(cancel.at("result").at("content").get<std::string>());
        require(ended.at("tool") == "ComputerCancelSession", "cancel result lost its tool name");
        require(ended.at("results").at(0).at("ok") == true, "cancel failed");
        require(ended.at("results").at(0).at("value").at("active") == false,
            "cancel did not return inactive state");
        require(resident.running(), "a disconnected Hub client stopped the resident process");

        std::cout << "Computer Use V2 Message Hub command/ACK/correlation/lifetime PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "computer_resident_hub_test: " << error.what() << '\n';
        return 1;
    }
}
