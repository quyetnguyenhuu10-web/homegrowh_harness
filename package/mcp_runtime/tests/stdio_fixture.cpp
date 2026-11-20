#include <nlohmann/json.hpp>
#include <iostream>
#include <fstream>
#include <string>
#include <chrono>
#include <thread>

int main(int argc, char** argv)
{
    using nlohmann::json;
    auto methods = json::array();
    const std::string mode = argc > 1 ? argv[1] : "";
    unsigned page = 0;
    for (std::string line; std::getline(std::cin, line);)
    {
        const auto request = json::parse(line);
        methods.push_back(request.at("method"));
        if (!request.contains("id"))
            continue;
        json result, error;
        if (request.at("method") == "initialize")
            result = {{"protocolVersion", "2025-11-25"},
                      {"capabilities", {{"tools", json::object()}}},
                      {"serverInfo", {{"name", "native-fixture"}, {"version", "1"}}}};
        else if (request.at("method") == "tools/list" && (mode == "repeat" || mode == "limit"))
            result = {{"tools", json::array()},
                      {"nextCursor", mode == "repeat" ? "same" : std::to_string(++page)}};
        else if (request.at("method") == "tools/list")
            result = request.at("params").contains("cursor")
                         ? json{{"tools",
                                 json::array({{{"name", "second"}, {"inputSchema", {{"type", "object"}}}}})}}
                         : json{{"tools",
                                 json::array({{{"name", "echo"}, {"inputSchema", {{"type", "object"}}}}})},
                                {"nextCursor", "page-two"}};
        else if (request.at("method") == "tools/call")
        {
            if (mode == "slow-call")
                std::this_thread::sleep_for(std::chrono::milliseconds(1400));
            if (request.at("params").at("name") == "failure")
                error = {
                    {"code", -32602}, {"message", "original fixture error"}, {"data", {{"retained", 42}}}};
            else if (request.at("params").at("name") == "probe_write")
            {
                const auto target = request.at("params").at("arguments").at("path").get<std::string>();
                std::ofstream file(target, std::ios::app);
                const bool allowed = file.good();
                if (allowed)
                    file << "mcp-sandbox-fixture\n";
                result = {{"content", json::array({{{"type", "text"},
                                                    {"text", json{{"write_allowed", allowed}}.dump()}}})}};
            }
            else
                result = {{"content",
                           json::array({{{"type", "text"},
                                         {"text", json{{"arguments", request.at("params").at("arguments")},
                                                       {"methods", methods}}
                                                      .dump()}}})}};
        }
        else
            return 2;
        auto reply = json{{"jsonrpc", "2.0"}, {"id", request.at("id")}};
        if (error.is_null())
            reply["result"] = std::move(result);
        else
            reply["error"] = std::move(error);
        std::cout << reply.dump() << '\n' << std::flush;
    }
}
