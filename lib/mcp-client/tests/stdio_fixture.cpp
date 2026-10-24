#include <nlohmann/json.hpp>

#include <iostream>
#include <string>

int main(int argc, char** argv)
{
    const std::string expected = argc > 1 ? argv[1] : "";
    for (std::string line; std::getline(std::cin, line);)
    {
        const auto request = nlohmann::json::parse(line);
        if (request.contains("method") && request["method"] == "initialize")
        {
            std::cout << nlohmann::json({
                {"jsonrpc", "2.0"}, {"id", request["id"]},
                {"result", {
                    {"protocolVersion", request["params"]["protocolVersion"]},
                    {"capabilities", {{"tools", {{"listChanged", false}}}}},
                    {"serverInfo", {{"name", "fixture"}, {"version", "1.0"}}}
                }}
            }).dump() << '\n' << std::flush;
            continue;
        }
        if (request.contains("method") && request["method"] == "tools/list")
            std::cout << R"({"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info"}})" << '\n';
        if (!request.contains("id")) continue;
        std::cout << nlohmann::json({
            {"jsonrpc", "2.0"}, {"id", request["id"]},
            {"result", {{"method", request["method"]},
                {"params", request.value("params", nlohmann::json::object())},
                {"argv", expected}}}
        }).dump() << '\n' << std::flush;
    }
    return 0;
}
