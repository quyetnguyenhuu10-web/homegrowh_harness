#include "mcp_catalog.h"
#include <cctype>
#include <iomanip>
#include <set>
#include <sstream>

namespace sessions_v2::detail {
namespace {
using Json = nlohmann::json;
Result<Json> invalid(std::string message, Json data = Json::object()) {
    return Result<Json>::failure(Error{"sessions_v2", "load_mcp", "validation_error", std::move(message), {std::move(data)}, {}});
}
std::string alias(const std::string& server, const std::string& name) {
    std::uint64_t hash = 14695981039346656037ull;
    for (const auto ch : server + '\0' + name) { hash ^= static_cast<unsigned char>(ch); hash *= 1099511628211ull; }
    std::ostringstream stream; stream << "mcp_" << std::hex << std::setw(16) << std::setfill('0') << hash << '_';
    auto result = stream.str();
    for (const unsigned char ch : name) {
        if (result.size() >= 64) break;
        result += ch < 128 && (std::isalnum(ch) || ch == '_' || ch == '-') ? static_cast<char>(ch) : '_';
    }
    return result;
}
}
Result<Json> selected_mcp_ids(const Json& call) {
    const auto& function = call.at("function");
    if (!function.contains("arguments") || !function["arguments"].is_string()) return invalid("MCP selection must be JSON");
    const auto args = Json::parse(function["arguments"].get<std::string>(), nullptr, false);
    if (!args.is_object() || args.size() != 1 || !args.contains("servers") || !args["servers"].is_array() || args["servers"].empty())
        return invalid("LoadMcp requires a nonempty explicit servers array; there is no load-all operation");
    std::set<std::string> seen;
    for (const auto& item : args["servers"]) {
        if (!item.is_string()) return invalid("MCP IDs must be strings");
        const auto id = item.get<std::string>();
        if (id.empty() || id.size() > 160 || id.find('\0') != std::string::npos || !seen.insert(id).second)
            return invalid("MCP IDs must be distinct, nonempty identifiers", {{"server_id", id}});
    }
    return Result<Json>::success(Json(args["servers"]));
}
Result<Json> import_mcp_tools(const Json& snapshots, const Json& existing, const Json& reserved_definitions) {
    Json routes = existing;
    std::set<std::string> reserved;
    for (const auto& definition : reserved_definitions) reserved.insert(definition.at("function").at("name").get<std::string>());
    for (const auto& snapshot : snapshots) {
        if (!snapshot.is_object() || !snapshot.contains("server_id") || !snapshot["server_id"].is_string()
            || !snapshot.contains("server_name") || !snapshot["server_name"].is_string()
            || !snapshot.contains("generation") || !snapshot["generation"].is_string()
            || !snapshot.contains("tools") || !snapshot["tools"].is_array()) return invalid("MCP tools snapshot is invalid", snapshot);
        const auto server = snapshot["server_id"].get<std::string>();
        if (server.empty() || snapshot["server_name"].get_ref<const std::string&>().empty()
            || snapshot["generation"].get_ref<const std::string&>().empty())
            return invalid("MCP identity/name/generation is empty", snapshot);
        for (auto it = routes.begin(); it != routes.end();) {
            if (it.value().at("server_id") == server) it = routes.erase(it); else ++it;
        }
        std::set<std::string> names;
        for (const auto& tool : snapshot["tools"]) {
            if (!tool.is_object() || !tool.contains("name") || !tool["name"].is_string()
                || tool["name"].get_ref<const std::string&>().empty() || !tool.contains("inputSchema")
                || !tool["inputSchema"].is_object() || (tool.contains("description") && !tool["description"].is_string()))
                return invalid("MCP tool requires a name and inputSchema object", tool);
            const auto original = tool["name"].get<std::string>();
            if (!names.insert(original).second || original.find('\0') != std::string::npos) return invalid("Duplicate or invalid MCP tool name", tool);
            const auto name = alias(server, original);
            if (reserved.contains(name) || routes.contains(name)) return invalid("MCP tool alias collides with an active or reserved tool", {{"name", name}});
            routes[name] = {{"server_id", server}, {"server_name", snapshot["server_name"]},
                {"generation", snapshot["generation"]}, {"name", original},
                {"definition", {{"type", "function"}, {"function", {{"name", name},
                    {"description", "[MCP " + server + "] " + tool.value("description", original)}, {"parameters", tool["inputSchema"]}}}}}};
        }
    }
    return Result<Json>::success(std::move(routes));
}
Json mcp_definitions(const Json& routes) {
    auto definitions = Json::array();
    for (const auto& route : routes) definitions.push_back(route.at("definition"));
    return definitions;
}
Json mcp_event_origin(const Json& routes, const std::string& name) {
    if (name == "ListMcp" || name == "LoadMcp")
        return {{"kind", "mcp"}, {"role", "manager"}, {"tool_name", name}};
    const auto route = routes.find(name);
    if (route == routes.end()) return nullptr;
    return {{"kind", "mcp"}, {"server_id", route->at("server_id")},
        {"server_name", route->at("server_name")},
        {"generation", route->at("generation")}, {"tool_name", route->at("name")}};
}
Json mcp_event_origins(const Json& routes) {
    Json origins = {{"ListMcp", mcp_event_origin(routes, "ListMcp")},
        {"LoadMcp", mcp_event_origin(routes, "LoadMcp")}};
    for (auto it = routes.begin(); it != routes.end(); ++it)
        origins[it.key()] = mcp_event_origin(routes, it.key());
    return origins;
}
}
