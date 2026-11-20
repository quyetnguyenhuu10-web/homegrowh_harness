#include "run.rpc.support_public.h"
#include <set>

namespace mcp_runtime::detail
{
namespace
{
Result request_rpc(Server& server, const std::string& method, Json params, const std::string& id)
{
    if (server.config.protocol_version == "2026-07-28")
        params["_meta"] = {
            {"io.modelcontextprotocol/protocolVersion", server.config.protocol_version},
            {"io.modelcontextprotocol/clientInfo", {{"name", "homegrowh-harness"}, {"version", "1"}}},
            {"io.modelcontextprotocol/clientCapabilities", Json::object()}};
    auto sent = server.connection.send(
        {{"jsonrpc", "2.0"}, {"id", id}, {"method", method}, {"params", std::move(params)}});
    const auto transport_failure = [&](Error error)
    {
        server.ready = false;
        auto closed = server.connection.disconnect();
        if (!closed)
            return Result::failure({"mcp_runtime",
                                    method,
                                    "dependency_error",
                                    "MCP transport and cleanup failed",
                                    {},
                                    {std::move(error), std::move(*closed.error)}});
        return Result::failure(std::move(error));
    };
    if (!sent)
        return transport_failure(std::move(*sent.error));
    for (;;)
    {
        auto read = server.connection.receive();
        if (!read)
            return transport_failure(std::move(*read.error));
        const auto& message = *read.value;
        if (message.contains("method"))
        {
            if (message.contains("id"))
                return transport_failure({"mcp_runtime",
                                          method,
                                          "unsupported_server_request",
                                          "MCP server-initiated requests are not supported by this caller",
                                          {message},
                                          {}});
            continue;
        }
        if (!message.contains("id") || message["id"] != id)
            return transport_failure(
                {"mcp_runtime", method, "protocol_error", "MCP response identity mismatch", {message}, {}});
        if (message.contains("error"))
            return Result::failure({"mcp_server",
                                    method,
                                    "json_rpc_error",
                                    message["error"].is_object()
                                        ? message["error"].value("message", std::string("MCP JSON-RPC error"))
                                        : "MCP JSON-RPC error",
                                    {{{"server_id", server.config.server_id}, {"response", message}}},
                                    {}});
        if (!message.contains("result"))
            return Result::failure(
                {"mcp_runtime", method, "protocol_error", "MCP response has no result", {message}, {}});
        return Result::success(message["result"]);
    }
}
} // namespace
Result rpc(Server& server, const Json& request)
{
    std::lock_guard lock(server.operation);
    if (server.stop.stop_requested())
        return Result::failure({"mcp_runtime", "call", "cancelled", "MCP runtime is closing", {}, {}});
    if (!server.ready.load())
        return Result::failure({"mcp_runtime",
                                request.at("method"),
                                "not_connected",
                                "MCP is not connected",
                                {{{"server_id", server.config.server_id}}},
                                {}});
    const auto method = request.at("method").get<std::string>();
    const auto id = request.at("id").get<std::string>();
    if (method == "tools")
    {
        auto tools = Json::array();
        std::string cursor;
        std::set<std::string> cursors;
        std::size_t catalog_bytes = 0;
        constexpr std::size_t max_catalog_bytes = 8 * 1024 * 1024;
        do
        {
            if (server.stop.stop_requested())
                return Result::failure(
                    {"mcp_runtime", "tools/list", "cancelled", "MCP runtime is closing", {}, {}});
            if (cursors.size() >= 256)
                return Result::failure({"mcp_runtime",
                                        "tools/list",
                                        "protocol_error",
                                        "MCP tool catalog exceeds 256 pages",
                                        {{{"server_id", server.config.server_id}}},
                                        {}});
            auto params = Json::object();
            if (!cursor.empty())
                params["cursor"] = cursor;
            auto result =
                request_rpc(server, "tools/list", params, id + "." + std::to_string(cursors.size()));
            if (!result)
                return result;
            if (!result.value->is_object() || !result.value->contains("tools") ||
                !(*result.value)["tools"].is_array())
                return Result::failure({"mcp_runtime",
                                        "tools/list",
                                        "protocol_error",
                                        "MCP returned no tools array",
                                        {*result.value},
                                        {}});
            for (const auto& tool : (*result.value)["tools"])
            {
                const auto bytes = tool.dump().size() + 1;
                if (bytes > max_catalog_bytes - catalog_bytes)
                    return Result::failure({"mcp_runtime",
                                            "tools/list",
                                            "protocol_error",
                                            "MCP tool catalog exceeds 8 MiB",
                                            {{{"server_id", server.config.server_id}}},
                                            {}});
                catalog_bytes += bytes;
                tools.push_back(tool);
            }
            cursor.clear();
            if (result.value->contains("nextCursor") && !(*result.value)["nextCursor"].is_null())
            {
                if (!(*result.value)["nextCursor"].is_string() ||
                    (*result.value)["nextCursor"].get_ref<const std::string&>().empty())
                    return Result::failure({"mcp_runtime",
                                            "tools/list",
                                            "protocol_error",
                                            "Invalid MCP pagination cursor",
                                            {*result.value},
                                            {}});
                cursor = (*result.value)["nextCursor"].get<std::string>();
                if (!cursors.insert(cursor).second)
                    return Result::failure({"mcp_runtime",
                                            "tools/list",
                                            "protocol_error",
                                            "Repeated MCP pagination cursor",
                                            {*result.value},
                                            {}});
            }
        } while (!cursor.empty());
        return Result::success({{"server_id", server.config.server_id},
                                {"server_name", server.entry.value("name", server.config.server_id)},
                                {"generation", server.generation},
                                {"tools", std::move(tools)}});
    }
    if (request.value("generation", std::string{}) != server.generation)
        return Result::failure({"mcp_runtime",
                                "call",
                                "stale_generation",
                                "MCP was disconnected or reconnected; load its tools again",
                                {{{"server_id", server.config.server_id}}},
                                {}});
    const auto name = request.at("name").get<std::string>();
    if (!request.at("arguments").is_object())
        return Result::failure(
            {"mcp_runtime", "call", "validation_error", "MCP arguments must be an object", {}, {}});
    auto result =
        request_rpc(server, "tools/call", {{"name", name}, {"arguments", request.at("arguments")}}, id);
    if (result && result.value->is_object() && result.value->value("isError", false))
        return Result::failure(
            {"mcp_server",
             "tools/call",
             "tool_error",
             "MCP tool reported an error",
             {{{"server_id", server.config.server_id}, {"name", name}, {"result", *result.value}}},
             {}});
    return result;
}
} // namespace mcp_runtime::detail
