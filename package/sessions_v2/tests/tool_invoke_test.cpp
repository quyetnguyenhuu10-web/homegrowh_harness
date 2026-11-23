#include <tool/execute_batch.h>
#include <tool/tool_groups.h>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <set>

namespace
{
using nlohmann::json;
json load(const char* path)
{
    std::ifstream file(path);
    return json::parse(file);
}
void require(bool ok, const char* why)
{
    if (!ok)
        throw std::runtime_error(why);
}
json call(const json& calls)
{
    return {{"id", "provider-identity"},
            {"type", "function"},
            {"function", {{"name", "Execute"}, {"arguments", json{{"statusMessage", "Đang kiểm tra định tuyến tool"}, {"calls", calls}}.dump()}}}};
}
json item(const char* id, const char* tool, json data)
{
    return {{"id", id}, {"tool", tool}, {"data", std::move(data)}};
}
} // namespace
int main()
{
    try
    {
        const auto groups = json{{"standard", load(HH_STANDARD_TOOL_SCHEMA)},
                                 {"computer_use", load(HH_COMPUTER_TOOL_SCHEMA)},
                                 {"extension", load(HH_EXTENSION_TOOL_SCHEMA)}};
        const auto base = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        require(base.size() == 2 && sessions_v2::detail::advertised_tool(base, "Execute") &&
                    sessions_v2::detail::advertised_tool(base, "ToolCatalog"),
                "Only two fixed provider function definitions are allowed");
        std::string reason;
        const auto original =
            json{{"reads", json::array({{{"filePath", "D:/repo/hello.txt"}, {"offset", 17}}})},
                 {"vendor_data", {{"unused", json::array({1, nullptr, true})}}}};
        const auto routed = sessions_v2::detail::resolve_execute(
            call(json::array({item("a", "read", original)})), groups, json::object(), reason);
        require(routed && routed->size() == 1 && routed->at(0).call.at("function").at("name") == "read" &&
                    routed->at(0).call.at("id") == "provider-identity/child/0" &&
                    json::parse(routed->at(0).call.at("function").at("arguments").get<std::string>()) ==
                        original,
                "Execute did not preserve the exact original nested tool data");
        const auto computer = call(json::array({item("scan", "ComputerScanWindows", json::object())}));
        require(sessions_v2::detail::resolve_execute(computer, groups, json::object(), reason).has_value(),
                "Computer Use must be routable without ToolCatalog");
        const auto extension = call(json::array(
            {item("deploy", "ExtensionDeploy", json{{"extensionId", "sample"}, {"install", true}})}));
        auto loaded_extension =
            sessions_v2::detail::resolve_execute(extension, groups, json::object(), reason);
        require(loaded_extension && sessions_v2::detail::execute_has_extensions(*loaded_extension),
                "Extension must be routable without ToolCatalog, preserving Host approval");
        const auto mcp = json{{"mcp_alias", {{"server_id", "s"}, {"generation", "rev"}, {"name", "search"}}}};
        const auto complex =
            json{{"complex", {{"arr", json::array({1, 0.25, true, nullptr})}, {"$ref", "a/b"}}}};
        const auto mcp_call = call(json::array({item("mcp", "mcp_alias", complex)}));
        require(!sessions_v2::detail::resolve_execute(mcp_call, groups, json::object(), reason),
                "Unknown MCP alias must be discovered from trusted connected servers");
        const auto imported = sessions_v2::detail::resolve_execute(mcp_call, groups, mcp, reason);
        require(imported &&
                    json::parse(imported->at(0).call.at("function").at("arguments").get<std::string>()) ==
                        complex,
                "MCP payload changed during Execute routing");
        require(!sessions_v2::detail::resolve_execute(
                    call(json::array({item("one", "ToolCatalog", json::object())})), groups, mcp, reason),
                "Execute could recursively invoke ToolCatalog");
        require(!sessions_v2::detail::resolve_execute(
                    call(json::array({item("one", "RequestWorkspaceAccess", json{{"path", "D:/a"}}),
                                      item("two", "read", original)})),
                    groups, mcp, reason),
                "Access grants cannot share a batch with other tool calls");
        require(
            !sessions_v2::detail::resolve_execute(
                call(json::array({item("duplicate", "read", original), item("duplicate", "read", original)})),
                groups, mcp, reason),
            "Duplicate Execute child IDs were not rejected");
        std::cout << "Execute: direct native groups, exact MCP data, strict manager boundary PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
