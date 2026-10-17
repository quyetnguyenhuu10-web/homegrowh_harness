#include <Windows.h>
#include <nlohmann/json.hpp>
#include <iostream>
#include <string>

int main()
{
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return 2;
    const BOOL restricted = IsTokenRestricted(raw);
    CloseHandle(raw);
    std::string bootstrap;
    if (!std::getline(std::cin, bootstrap)) return 3;
    try
    {
        const auto init = nlohmann::json::parse(bootstrap);
        if (init.value("mode", "") != "stream") return 4;
        if (!init.contains("tool_definitions") || !init.at("tool_definitions").is_array()) return 5;
        std::string line;
        while (std::getline(std::cin, line))
        {
            const auto input = nlohmann::json::parse(line);
            const auto& call = input.at("tool_call");
            const auto id = call.at("id").get<std::string>();
            const auto& name = call.at("function").at("name").get_ref<const std::string&>();
            nlohmann::json content;
            if (name == "ComputerRegisterSession" || name == "ComputerCancelSession")
            {
                const bool active = name == "ComputerRegisterSession";
                content = {{"version", 1}, {"call_id", id}, {"tool", name},
                    {"results", nlohmann::json::array({{{"ok", true},
                        {"value", {{"active", active}}}, {"error", nullptr}}})}};
                content = {{"version", 1}, {"call_id", id}, {"tool", name},
                    {"results", nlohmann::json::array({{{"ok", true},
                        {"value", content}, {"error", nullptr}}})}};
            }
            else
                content = {{"restricted", restricted != FALSE},
                    {"definition_count", init.at("tool_definitions").size()},
                    {"pid", GetCurrentProcessId()}};
            std::cout << nlohmann::json{
                {"command_id", input.at("command_id")},
                {"tool_call", call},
                {"result", {{"role", "tool"}, {"tool_call_id", id},
                    {"content", content.dump()}}}
            }.dump() << std::endl;
        }
    }
    catch (const std::exception&) { return 6; }
    return 0;
}
