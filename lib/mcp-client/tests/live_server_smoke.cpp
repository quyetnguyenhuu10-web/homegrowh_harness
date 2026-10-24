#include <mcp_client>

#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    using nlohmann::json;

    void report(const mcp_client::Error& error)
    {
        std::cerr << error.source << '/' << error.operation << " [" << error.type
                  << "]: " << error.message << '\n';
        for (const auto& cause : error.causes) report(cause);
        if (!error.data.empty())
            std::cerr << "  data: " << json(error.data).dump() << '\n';
    }

    template <typename T>
    T unwrap(mcp_client::Result<T> outcome)
    {
        if (!outcome)
        {
            report(*outcome.error);
            throw std::runtime_error("MCP Client request failed");
        }
        return std::move(*outcome.value);
    }

    void unwrap(mcp_client::Result<void> outcome)
    {
        if (!outcome)
        {
            report(*outcome.error);
            throw std::runtime_error("MCP Client request failed");
        }
    }

    json request(int id, const std::string& method, json params = json::object())
    {
        return {{"jsonrpc", "2.0"}, {"id", id}, {"method", method},
                {"params", std::move(params)}};
    }

    json expect_result(mcp_client::Connection& connection, int id)
    {
        for (int messages = 0; messages < 30; ++messages)
        {
            auto received = unwrap(connection.receive());
            if (received.contains("method"))
            {
                std::cout << "Notification/request: " << received["method"] << '\n';
                continue;
            }
            if (!received.contains("id") || received["id"] != id)
                throw std::runtime_error("Unexpected response ID");
            if (received.contains("error"))
                throw std::runtime_error("Server rejected request: " + received["error"].dump());
            if (!received.contains("result"))
                throw std::runtime_error("Missing JSON-RPC result");
            return received["result"];
        }
        throw std::runtime_error("No matching response after 30 messages");
    }
}

int main(int argc, char** argv)
{
    try
    {
        if (argc != 3)
            throw std::runtime_error("Usage: mcp_client_live_smoke <server-exe> <server-cwd>");
        const auto config = unwrap(mcp_client::parse_server_config(
            "codebase-memory-mcp",
            {{"type", "stdio"}, {"command", argv[1]}, {"cwd", argv[2]},
             {"args", json::array()}, {"timeout_ms", 30000}}));
        mcp_client::Connection connection;
        unwrap(connection.connect(config));
        std::cout << "Connected via stdio: " << connection.server_id() << '\n';

        unwrap(connection.send(request(1, "initialize", {
            {"protocolVersion", "2025-11-25"},
            {"capabilities", json::object()},
            {"clientInfo", {{"name", "homegrowh-harness-mcp-smoke"}, {"version", "1.0"}}}
        })));
        const auto initialized = expect_result(connection, 1);
        std::cout << "Initialized: " << initialized.value("protocolVersion", "unknown")
                  << " server=" << initialized.value("serverInfo", json::object()).dump() << '\n';

        unwrap(connection.send({{"jsonrpc", "2.0"}, {"method", "notifications/initialized"}}));
        unwrap(connection.send(request(2, "tools/list")));
        const auto listed = expect_result(connection, 2);
        if (!listed.contains("tools") || !listed["tools"].is_array())
            throw std::runtime_error("Invalid tools/list result");
        std::cout << "Discovered " << listed["tools"].size() << " tools:\n";
        for (const auto& tool : listed["tools"])
            std::cout << "  " << tool.value("name", "<unknown>") << '\n';

        unwrap(connection.send(request(3, "ping")));
        std::cout << "Ping result: " << expect_result(connection, 3).dump() << '\n';
        unwrap(connection.disconnect());
        std::cout << "MCP LIVE SMOKE PASS\n";
        return 0;
    }
    catch (const std::exception& ex)
    {
        std::cerr << "MCP LIVE SMOKE FAILED: " << ex.what() << '\n';
        return 1;
    }
}
