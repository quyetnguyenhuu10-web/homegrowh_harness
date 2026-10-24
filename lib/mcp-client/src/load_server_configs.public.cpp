#include <mcp_client>

#include "read_toml.h"

#include <map>

namespace mcp_client
{
    Result<std::map<std::string, ServerConfig>> load_server_configs(
        const std::filesystem::path& path)
    {
        auto loaded = detail::read_toml(path);
        if (!loaded)
            return Result<std::map<std::string, ServerConfig>>::failure(
                {"mcp_client", "load_server_configs", "dependency_error",
                    "Unable to read MCP TOML configuration",
                    {{{"path", path.string()}}}, {std::move(*loaded.error)}});
        if (!loaded.value->is_object() || !loaded.value->contains("mcpServers")
            || !(*loaded.value)["mcpServers"].is_object())
            return Result<std::map<std::string, ServerConfig>>::failure(
                {"mcp_client", "load_server_configs", "validation_error",
                    "MCP TOML requires an [mcpServers] table",
                    {{{"path", path.string()}, {"field", "mcpServers"}}}, {}});
        std::map<std::string, ServerConfig> servers;
        const auto& entries = (*loaded.value)["mcpServers"];
        for (auto it = entries.begin(); it != entries.end(); ++it)
        {
            auto config = parse_server_config(it.key(), it.value());
            if (!config)
                return Result<std::map<std::string, ServerConfig>>::failure(
                    {"mcp_client", "load_server_configs", "dependency_error",
                        "Invalid MCP server configuration",
                        {{{"path", path.string()}, {"server_id", it.key()}}},
                        {std::move(*config.error)}});
            servers.emplace(it.key(), std::move(*config.value));
        }
        return Result<std::map<std::string, ServerConfig>>::success(std::move(servers));
    }
}
