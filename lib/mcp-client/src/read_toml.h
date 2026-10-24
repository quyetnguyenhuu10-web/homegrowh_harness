#pragma once

#include <mcp_client>

#include <filesystem>

namespace mcp_client::detail
{
    // Reads one TOML file to an equivalent data object. No schema policy,
    // process spawn, protocol handling or knowledge of other leaf operations.
    Result<nlohmann::json> read_toml(const std::filesystem::path& path);
}
