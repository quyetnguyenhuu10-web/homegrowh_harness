#include <mcp_client>

#include <limits>
#include <string_view>

namespace
{
    bool lowercase_alphanumeric(std::string_view value)
    {
        for (const auto character : value)
            if (!((character >= 'a' && character <= 'z')
                || (character >= '0' && character <= '9')))
                return false;
        return true;
    }

    bool valid_tunnel_id(std::string_view id)
    {
        constexpr std::string_view prefix = "tunnel_";
        if (!id.starts_with(prefix)) return false;
        id.remove_prefix(prefix.size());
        if (id.size() == 32) return lowercase_alphanumeric(id);
        return id.size() == 37 && id[4] == '_'
            && lowercase_alphanumeric(id.substr(0, 4))
            && lowercase_alphanumeric(id.substr(5));
    }

    bool valid_generic_tunnel_id(std::string_view id)
    {
        if (id.empty() || id.size() > 160 || id == "." || id == "..") return false;
        if (!((id.front() >= 'a' && id.front() <= 'z')
            || (id.front() >= 'A' && id.front() <= 'Z')
            || (id.front() >= '0' && id.front() <= '9'))) return false;
        for (const auto c : id)
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.'))
                return false;
        return true;
    }

    bool valid_hosted_base_url(std::string_view base)
    {
        // The MCP connector-facing base is explicitly supplied by the caller.
        // It is an HTTPS URL, never the tunnel-client control-plane address.
        constexpr std::string_view scheme = "https://";
        if (!base.starts_with(scheme)) return false;
        base.remove_prefix(scheme.size());
        const auto authority_end = base.find('/');
        const auto authority = base.substr(0, authority_end);
        if (authority.empty()) return false;
        for (const auto character : base)
            if (static_cast<unsigned char>(character) <= 0x20 || character == 0x7f
                || character == '?' || character == '#' || character == '@'
                || character == '\\')
                return false;
        // Permit an optional HTTPS port (and bracketed IPv6) on rollouts
        // served through a proxy, while disallowing user-info and URL tricks.
        std::string_view hostname;
        std::string_view port;
        if (authority.front() == '[')
        {
            const auto bracket = authority.find(']');
            if (bracket == std::string_view::npos || bracket == 1) return false;
            hostname = authority.substr(1, bracket - 1);
            const auto remainder = authority.substr(bracket + 1);
            if (!remainder.empty())
            {
                if (!remainder.starts_with(':')) return false;
                port = remainder.substr(1);
            }
            if (hostname.find(':') == std::string_view::npos) return false;
            for (const auto character : hostname)
                if (!((character >= 'a' && character <= 'f')
                    || (character >= 'A' && character <= 'F')
                    || (character >= '0' && character <= '9')
                    || character == ':' || character == '.'))
                    return false;
        }
        else
        {
            const auto colon = authority.find(':');
            hostname = authority.substr(0, colon);
            if (colon != std::string_view::npos)
                port = authority.substr(colon + 1);
            if (hostname.empty() || hostname.front() == '.' || hostname.back() == '.'
                || hostname.front() == '-' || hostname.back() == '-')
                return false;
            for (const auto character : hostname)
                if (!((character >= 'a' && character <= 'z')
                    || (character >= 'A' && character <= 'Z')
                    || (character >= '0' && character <= '9')
                    || character == '.' || character == '-'))
                    return false;
        }
        if (authority.find(':') != std::string_view::npos && port.empty()
            && authority.back() != ']')
            return false;
        if (!port.empty())
        {
            if (port.size() > 5) return false;
            unsigned value = 0;
            for (const auto character : port)
            {
                if (character < '0' || character > '9') return false;
                value = value * 10 + static_cast<unsigned>(character - '0');
            }
            if (value == 0 || value > 65535) return false;
        }
        // A rollout-specific path prefix is allowed, but cannot traverse paths.
        if (authority_end != std::string_view::npos)
        {
            const auto path = base.substr(authority_end);
            if (path.find('%') != std::string_view::npos) return false;
            std::size_t cursor = 0;
            while (cursor < path.size())
            {
                const auto end = path.find('/', cursor + 1);
                const auto segment = path.substr(cursor + 1,
                    end == std::string_view::npos ? end : end - cursor - 1);
                if (segment == "." || segment == "..") return false;
                if (end == std::string_view::npos) break;
                cursor = end;
            }
        }
        return true;
    }
}

namespace mcp_client
{
    Result<ServerConfig> parse_server_config(
        const std::string& server_id, const nlohmann::json& entry)
    {
        const auto fail = [](std::string message) {
            return Result<ServerConfig>::failure(
                {"mcp_client", "parse_server_config", "validation_error",
                    std::move(message), {}, {}});
        };
        if (server_id.empty() || server_id.size() > 160)
            return fail("server_id must contain 1..160 characters");
        if (!entry.is_object()) return fail("MCP server entry must be an object");
        ServerConfig config;
        config.server_id = server_id;
        if (entry.contains("type") && !entry["type"].is_string())
            return fail("type must be a string");
        if (entry.contains("command") && entry.contains("url"))
            return fail("A server cannot declare both command and url");
        const bool generic_tunnel = entry.contains("tunnel_url_template");
        const bool legacy_tunnel = entry.contains("hosted_tunnel_base_url");
        const bool tunnel = entry.contains("tunnel_id") || generic_tunnel || legacy_tunnel;
        if (generic_tunnel && legacy_tunnel)
            return fail("Specify either tunnel_url_template or legacy hosted_tunnel_base_url");
        if (tunnel && (!entry.contains("tunnel_id")
            || (!generic_tunnel && !legacy_tunnel)))
            return fail("Tunnel requires tunnel_id and an explicit HTTPS endpoint template");
        if (tunnel && (entry.contains("command") || entry.contains("url")))
            return fail("Tunnel cannot declare command or direct url");
        const auto type = entry.value("type", std::string{});
        if (type == "stdio" || (type.empty() && entry.contains("command")))
        {
            config.transport = Transport::stdio;
            if (tunnel) return fail("Tunnel requires http transport");
            if (entry.contains("url")) return fail("stdio cannot declare url");
            if (!entry.contains("command") || !entry["command"].is_string())
                return fail("stdio requires command");
            config.command = entry["command"].get<std::string>();
            if (config.command.empty()) return fail("stdio command must not be empty");
            if (config.command.find('\0') != std::string::npos)
                return fail("stdio command contains NUL");
            if (entry.contains("args"))
            {
                if (!entry["args"].is_array()) return fail("args must be an array");
                for (const auto& arg : entry["args"])
                {
                    if (!arg.is_string()) return fail("args must contain strings only");
                    const auto text = arg.get<std::string>();
                    if (text.find('\0') != std::string::npos)
                        return fail("stdio argument contains NUL");
                    config.args.push_back(text);
                }
            }
            if (entry.contains("cwd"))
            {
                if (!entry["cwd"].is_string()) return fail("cwd must be a string");
                config.cwd = std::filesystem::u8path(entry["cwd"].get<std::string>());
            }
            if (entry.contains("env"))
            {
                if (!entry["env"].is_object()) return fail("env must be an object");
                for (auto it = entry["env"].begin(); it != entry["env"].end(); ++it)
                {
                    if (!it.value().is_string()) return fail("env values must be strings");
                    config.env.emplace(it.key(), it.value().get<std::string>());
                }
            }
        }
        else if (type == "sse" || type == "http" || type == "streamable_http"
            || type == "streamable-http"
            || (type.empty() && (entry.contains("url") || tunnel)))
        {
            config.transport = type == "sse"
                ? Transport::legacy_sse : Transport::streamable_http;
            if (entry.contains("command")) return fail("HTTP/SSE cannot declare command");
            if (type == "sse" && tunnel)
                return fail("Tunnel uses HTTP POST, not legacy SSE transport");
            if (tunnel)
            {
                if (!entry["tunnel_id"].is_string()
                    || (generic_tunnel && !entry["tunnel_url_template"].is_string())
                    || (legacy_tunnel && !entry["hosted_tunnel_base_url"].is_string()))
                    return fail("Tunnel fields must be strings");
                config.tunnel_id = entry["tunnel_id"].get<std::string>();
                if (generic_tunnel)
                {
                    config.tunnel_url_template = entry["tunnel_url_template"].get<std::string>();
                    if (!valid_generic_tunnel_id(config.tunnel_id))
                        return fail("Invalid tunnel_id: use 1..160 safe URL path characters");
                    constexpr std::string_view token = "{tunnel_id}";
                    const auto position = config.tunnel_url_template.find(token);
                    const auto first_path = config.tunnel_url_template.find('/', 8);
                    if (position == std::string::npos
                        || config.tunnel_url_template.find(token, position + token.size()) != std::string::npos
                        || first_path == std::string::npos || position <= first_path
                        || config.tunnel_url_template.find('{', position + token.size()) != std::string::npos
                        || config.tunnel_url_template.find('}') != position + token.size() - 1)
                        return fail("Tunnel URL template requires exactly one {tunnel_id} in the HTTPS path");
                    config.url = config.tunnel_url_template;
                    config.url.replace(position, token.size(), config.tunnel_id);
                    if (!valid_hosted_base_url(config.url))
                        return fail("Tunnel URL template must resolve to a safe HTTPS endpoint");
                }
                else
                {
                    // Keep existing stored OpenAI entries readable; new entries
                    // use explicit provider-independent tunnel_url_template.
                    config.hosted_tunnel_base_url =
                        entry["hosted_tunnel_base_url"].get<std::string>();
                    if (!valid_tunnel_id(config.tunnel_id))
                        return fail("Invalid legacy OpenAI tunnel_id format");
                    if (!valid_hosted_base_url(config.hosted_tunnel_base_url))
                        return fail("hosted_tunnel_base_url must be an explicit HTTPS base URL");
                    auto base = config.hosted_tunnel_base_url;
                    while (base.ends_with('/')) base.pop_back();
                    config.url = base + "/v1/mcp/" + config.tunnel_id;
                }
            }
            else
            {
                if (!entry.contains("url") || !entry["url"].is_string())
                    return fail("HTTP/SSE requires url");
                config.url = entry["url"].get<std::string>();
                if (config.url.find('\0') != std::string::npos)
                    return fail("HTTP/SSE url contains NUL");
                if (!(config.url.starts_with("https://") || config.url.starts_with("http://")))
                    return fail("HTTP/SSE url must use http or https");
            }
            if (entry.contains("headers"))
            {
                if (!entry["headers"].is_object()) return fail("headers must be an object");
                for (auto it = entry["headers"].begin(); it != entry["headers"].end(); ++it)
                {
                    if (!it.value().is_string()) return fail("header values must be strings");
                    config.headers.emplace(it.key(), it.value().get<std::string>());
                }
            }
        }
        else return fail("MCP transport must be stdio, http or explicit sse");

        if (entry.contains("protocol_version"))
        {
            if (!entry["protocol_version"].is_string())
                return fail("protocol_version must be a string");
            config.protocol_version = entry["protocol_version"].get<std::string>();
        }
        if (config.transport == Transport::legacy_sse)
        {
            if (!entry.contains("protocol_version")
                || config.protocol_version != "2024-11-05")
                return fail("Legacy SSE requires explicit protocol_version 2024-11-05");
        }
        else if (config.protocol_version != "2025-11-25"
            && config.protocol_version != "2026-07-28")
            return fail("Unsupported protocol_version for stdio/HTTP transport");
        if (entry.contains("timeout_ms"))
        {
            if (!entry["timeout_ms"].is_number_unsigned()
                && !entry["timeout_ms"].is_number_integer())
                return fail("timeout_ms must be a positive integer");
            if (entry["timeout_ms"] < 1
                || entry["timeout_ms"] > std::numeric_limits<std::int32_t>::max())
                return fail("timeout_ms must fit a positive 32-bit integer");
            config.timeout_ms = entry["timeout_ms"].get<std::uint32_t>();
        }
        return Result<ServerConfig>::success(std::move(config));
    }
}
