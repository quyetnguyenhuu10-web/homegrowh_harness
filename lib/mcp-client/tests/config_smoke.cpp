#include <mcp_client>

#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    using nlohmann::json;

    void report(const mcp_client::Error& error)
    {
        std::cerr << json(error).dump(2) << '\n';
    }
    template <typename T>
    T unwrap(mcp_client::Result<T> result)
    {
        if (!result)
        {
            report(*result.error);
            throw std::runtime_error("MCP operation failed");
        }
        return std::move(*result.value);
    }
    void unwrap(mcp_client::Result<void> result)
    {
        if (!result)
        {
            report(*result.error);
            throw std::runtime_error("MCP operation failed");
        }
    }
    json read_result(mcp_client::Connection& connection, const json& id)
    {
        for (;;)
        {
            auto message = unwrap(connection.receive());
            if (message.contains("method"))
            {
                std::cout << "Event: " << message["method"] << '\n';
                continue;
            }
            if (message.at("id") != id)
                throw std::runtime_error("Unexpected MCP JSON-RPC response ID");
            if (message.contains("error"))
                throw std::runtime_error("MCP server returned JSON-RPC error: " + message["error"].dump());
            return message.at("result");
        }
    }

    mcp_client::ServerConfig require_config(const json& entry)
    {
        auto parsed = mcp_client::parse_server_config("config-test", entry);
        if (!parsed)
        {
            report(*parsed.error);
            throw std::runtime_error("Expected MCP configuration to be accepted");
        }
        return std::move(*parsed.value);
    }

    void reject_config(const json& entry)
    {
        const auto parsed = mcp_client::parse_server_config("config-test", entry);
        if (parsed || !parsed.error || parsed.error->type != "validation_error")
            throw std::runtime_error("Invalid MCP configuration accepted: " + entry.dump());
    }

    void verify_tunnel_and_legacy_sse_config()
    {
        // Provider-independent ID and route; neither is dictated by OpenAI.
        const auto generic = require_config({{"type", "http"},
            {"tunnel_id", "Vendor42_REGION-a"},
            {"tunnel_url_template", "https://mcp.vendor.example/tenant/{tunnel_id}/mcp"}});
        if (generic.transport != mcp_client::Transport::streamable_http
            || generic.tunnel_id != "Vendor42_REGION-a"
            || generic.tunnel_url_template != "https://mcp.vendor.example/tenant/{tunnel_id}/mcp"
            || generic.url != "https://mcp.vendor.example/tenant/Vendor42_REGION-a/mcp"
            || !generic.hosted_tunnel_base_url.empty())
            throw std::runtime_error("Generic tunnel URL must use its explicit template");
        for (const auto& invalid : {
            json{{"tunnel_id", "bad/id"}, {"tunnel_url_template", "https://mcp.example/{tunnel_id}"}},
            json{{"tunnel_id", ".."}, {"tunnel_url_template", "https://mcp.example/{tunnel_id}"}},
            json{{"tunnel_id", "valid"}, {"tunnel_url_template", "https://mcp.example/mcp"}},
            json{{"tunnel_id", "valid"}, {"tunnel_url_template", "https://mcp.example/{tunnel_id}/{tunnel_id}"}},
            json{{"tunnel_id", "valid"}, {"tunnel_url_template", "https://{tunnel_id}.example/mcp"}},
            json{{"tunnel_id", "valid"}, {"tunnel_url_template", "http://mcp.example/{tunnel_id}"}},
            json{{"tunnel_id", "valid"}, {"tunnel_url_template", "https://mcp.example/../{tunnel_id}"}},
            json{{"tunnel_id", "valid"}, {"tunnel_url_template", "https://mcp.example/{tunnel_id}"},
                 {"hosted_tunnel_base_url", "https://mcp.example"}}})
            reject_config(invalid);

        // The complete namespaced tunnel ID is an opaque identifier. The
        // connector-facing HTTPS base is supplied separately, never guessed.
        const std::string id = "tunnel_0123456789abcdef0123456789abcdef";
        const std::string namespaced = "tunnel_ab12_0123456789abcdef0123456789abcdef";
        const auto simple = require_config({{"type", "http"}, {"tunnel_id", id},
            {"hosted_tunnel_base_url", "https://mcp.example.test/"}});
        if (simple.transport != mcp_client::Transport::streamable_http
            || simple.url != "https://mcp.example.test/v1/mcp/" + id
            || simple.tunnel_id != id
            || simple.hosted_tunnel_base_url != "https://mcp.example.test/"
            || !simple.headers.empty())
            throw std::runtime_error("OpenAI tunnel connector configuration changed unexpectedly");
        const auto scoped = require_config({{"tunnel_id", namespaced},
            {"hosted_tunnel_base_url", "https://mcp.example.test/rollout/us/"},
            {"headers", {{"X-Client", "explicit"}}}});
        if (scoped.tunnel_id != namespaced
            || scoped.url != "https://mcp.example.test/rollout/us/v1/mcp/" + namespaced
            || scoped.headers.at("X-Client") != "explicit")
            throw std::runtime_error("Namespaced tunnel ID or hosted path was changed");
        const auto proxy = require_config({{"type", "streamable-http"},
            {"tunnel_id", id},
            {"hosted_tunnel_base_url", "https://mcp.example.test:8443/prefix"}});
        if (proxy.url != "https://mcp.example.test:8443/prefix/v1/mcp/" + id)
            throw std::runtime_error("Tunnel HTTPS port was not preserved");
        const auto ipv6 = require_config({{"type", "http"},
            {"tunnel_id", id}, {"hosted_tunnel_base_url", "https://[::1]:8443"}});
        if (ipv6.url != "https://[::1]:8443/v1/mcp/" + id)
            throw std::runtime_error("Tunnel IPv6 authority was not preserved");

        reject_config({{"type", "http"}, {"tunnel_id", id}});
        reject_config({{"type", "http"}, {"hosted_tunnel_base_url", "https://mcp.example.test"}});
        reject_config({{"type", "http"}, {"tunnel_id", 42},
            {"hosted_tunnel_base_url", "https://mcp.example.test"}});
        reject_config({{"type", "http"}, {"tunnel_id", id},
            {"hosted_tunnel_base_url", 42}});
        reject_config({{"type", "http"}, {"tunnel_id", id},
            {"hosted_tunnel_base_url", "https://mcp.example.test"},
            {"url", "https://other.example.test/mcp"}});
        reject_config({{"type", "stdio"}, {"command", "mcp"}, {"tunnel_id", id},
            {"hosted_tunnel_base_url", "https://mcp.example.test"}});
        reject_config({{"type", "sse"}, {"tunnel_id", id},
            {"hosted_tunnel_base_url", "https://mcp.example.test"}});
        for (const auto& bad_id : {
            std::string("tunnel_0123456789abcdef0123456789abcde"),
            std::string("tunnel_0123456789abcdef0123456789abcdeF"),
            std::string("tunnel_abc_0123456789abcdef0123456789abcdef"),
            std::string("tunnel_ABCDE_0123456789abcdef0123456789abcdef"),
            std::string("tunnel_ab12/0123456789abcdef0123456789abcdef"),
            std::string("tunnel_%2e_0123456789abcdef0123456789abcdef"),
            std::string("0123456789abcdef0123456789abcdef")})
            reject_config({{"type", "http"}, {"tunnel_id", bad_id},
                {"hosted_tunnel_base_url", "https://mcp.example.test"}});
        for (const auto& bad_base : {
            std::string("http://mcp.example.test"),
            std::string("https://"),
            std::string("https://user@mcp.example.test"),
            std::string("https://mcp.example.test:65536"),
            std::string("https://mcp.example.test:abc"),
            std::string("https://mcp.example.test?redirect=1"),
            std::string("https://mcp.example.test/#fragment"),
            std::string("https://mcp.example.test/../other"),
            std::string("https://mcp.example.test/%2e%2e/other"),
            std::string("https://mcp.example.test\r\nInjected: value")})
            reject_config({{"type", "http"}, {"tunnel_id", id},
                {"hosted_tunnel_base_url", bad_base}});

        const auto sse = require_config({{"type", "sse"},
            {"url", "https://legacy.example.test/events"},
            {"protocol_version", "2024-11-05"},
            {"headers", {{"Authorization", "Bearer provided-by-caller"}}}});
        if (sse.transport != mcp_client::Transport::legacy_sse
            || sse.protocol_version != "2024-11-05"
            || sse.url != "https://legacy.example.test/events"
            || sse.headers.at("Authorization") != "Bearer provided-by-caller")
            throw std::runtime_error("Explicit legacy SSE configuration was not preserved");
        const auto specified = require_config({{"type", "sse"},
            {"url", "https://legacy.example.test/events"},
            {"protocol_version", "2024-11-05"}});
        if (specified.protocol_version != "2024-11-05")
            throw std::runtime_error("Explicit legacy SSE protocol version changed");
        reject_config({{"type", "sse"}});
        reject_config({{"type", "sse"}, {"url", "https://legacy.example.test/events"}});
        reject_config({{"type", "sse"}, {"url", "https://legacy.example.test/events"},
            {"protocol_version", "2025-11-25"}});
        reject_config({{"type", "http"}, {"url", "https://mcp.example.test/mcp"},
            {"protocol_version", "2024-11-05"}});
        reject_config({{"type", "stdio"}, {"command", "mcp"},
            {"protocol_version", "2024-11-05"}});
    }
}

int main(int argc, char** argv)
{
    const bool validate_only = argc == 2
        && std::string(argv[1]) == "--validate-config";
    if (argc != 3 && !validate_only)
    {
        std::cerr << "Usage: mcp_client_config_smoke <mcp.toml> <server_id>"
                  << " | --validate-config\n";
        return 2;
    }
    try
    {
        verify_tunnel_and_legacy_sse_config();
        if (validate_only)
        {
            std::cout << "MCP CONFIG VALIDATION PASS\n";
            return 0;
        }
        const auto config = unwrap(mcp_client::load_server_configs(argv[1]));
        const auto chosen = config.find(argv[2]);
        if (chosen == config.end())
            throw std::runtime_error("Selected server is not declared in TOML");
        mcp_client::Connection connection;
        unwrap(connection.connect_from_toml(argv[1], argv[2]));
        std::cout << "Transport opened: " << connection.server_id() << '\n';

        const bool modern = chosen->second.protocol_version == "2026-07-28";
        if (modern)
        {
            const auto discovered = unwrap(connection.discover(
                "mcp-discover", "homegrowh-mcp-config-smoke", "1"));
            std::cout << "MCP discovered: " << discovered.at("supportedVersions").dump() << '\n';
        }
        else
        {
            const auto initialized = unwrap(connection.initialize(
                "mcp-init", "homegrowh-mcp-config-smoke", "1"));
            std::cout << "MCP initialized: " << initialized.value("protocolVersion", "unknown")
                      << " server=" << initialized.value("serverInfo", json::object()).dump() << '\n';
        }

        json params = json::object();
        if (modern)
            params["_meta"] = {
                {"io.modelcontextprotocol/protocolVersion", chosen->second.protocol_version},
                {"io.modelcontextprotocol/clientInfo",
                    {{"name", "homegrowh-mcp-config-smoke"}, {"version", "1"}}},
                {"io.modelcontextprotocol/clientCapabilities", json::object()}
            };
        unwrap(connection.send({{"jsonrpc", "2.0"}, {"id", "mcp-tools"},
            {"method", "tools/list"}, {"params", params}}));
        const auto tools = read_result(connection, "mcp-tools");
        if (!tools.is_object() || !tools.contains("tools") || !tools["tools"].is_array())
            throw std::runtime_error("MCP tools/list returned no tools array");
        std::cout << "MCP tools discovered: " << tools["tools"].size() << '\n';
        for (const auto& tool : tools["tools"])
            std::cout << "  " << tool.value("name", "<unnamed>") << '\n';

        unwrap(connection.disconnect());
        std::cout << "MCP TOML CONNECT PASS\n";
        return 0;
    }
    catch (const std::exception& ex)
    {
        std::cerr << "MCP TOML CONNECT FAIL: " << ex.what() << '\n';
        return 1;
    }
}
