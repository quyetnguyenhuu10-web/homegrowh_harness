#include <model_protocol>
#include <context/load_result_text.h>
#include <context/tool_result_projection.h>

#include <nlohmann/json.hpp>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
using nlohmann::json;

void require(bool ok, const char* message)
{
    if (!ok)
        throw std::runtime_error(message);
}
} // namespace

int main()
{
    try
    {
        std::ifstream file(HH_TOOL_RESULT_RULES);
        require(static_cast<bool>(file), "Tool result rules missing");
        const auto rules = json::parse(file);

        // The complete original MCP inputSchema is intentionally opaque:
        // arbitrary vendor-specific keys and nested JSON must survive.
        const json definition = json::parse(R"({
          "type": "function",
          "function": {
            "name": "mcp_example",
            "description": "Arbitrary MCP",
            "parameters": {
              "type": "object",
              "properties": {
                "vendor/array": {"oneOf": [
                  {"type": "array", "items": {"$ref": "#/$defs/item"}},
                  {"type": "null"}
                ]},
                "opaque_field": {"type": "object", "additionalProperties": true}
              },
              "$defs": {"item": {"type": "object"}}
            }
          }
        })");
        const json results = json::array(
            {{{"name", "ToolCatalog"},
              {"value",
               {{"status", "available"},
                {"group", "extension"},
                {"definitions", json::array({definition})}}}},
             // A saved conversation may still contain calls from the old name.
             {{"name", "Load"},
              {"value",
               {{"status", "available"}, {"group", "standard"}, {"definitions", json::array({definition})}}}},
             {{"name", "LoadTool"},
              {"value",
               {{"status", "loaded"}, {"group", "extension"}, {"definitions", json::array({definition})}}}},
             {{"name", "LoadMcp"},
              {"value",
               {{"status", "loaded"},
                {"servers", json::array({"srv-1"})},
                {"tools", json::array({"mcp_example"})},
                {"definitions", json::array({definition})}}}},
             {{"name", "LoadMcp"},
              {"value",
               {{"status", "error"},
                {"error",
                 {{"source", "sessions_v2"},
                  {"operation", "LoadMcp"},
                  {"type", "validation_error"},
                  {"message", "Unknown server"},
                  {"data", json::array()},
                  {"causes", json::array()}}}}}}});

        json calls = json::array();
        json historical = json::array();
        std::size_t index = 0;
        for (const auto& item : results)
        {
            const auto name = item.at("name").get<std::string>();
            const auto id = "load-call-" + std::to_string(index++);
            calls.push_back(
                {{"id", id}, {"type", "function"}, {"function", {{"name", name}, {"arguments", "{}"}}}});
            const json raw = {{"role", "tool"}, {"tool_call_id", id}, {"content", item.at("value").dump()}};
            historical.push_back(raw);
            auto projected = raw;
            require(sessions_v2::detail::project_load_result_for_model(name, projected),
                    "Loader result was not converted to text");
            sessions_v2::detail::project_tool_result_for_model(projected, rules, &model_protocol::tool_results::project);
            const auto text = projected.at("content").get<std::string>();
            const auto marker = name + "\nFull result and tool schemas (JSON):\n";
            require(text.starts_with(marker) && json::parse(text.substr(marker.size())) == item.at("value"),
                    "Loader text did not preserve the entire JSON result");
            require(!sessions_v2::detail::project_load_result_for_model(name, projected),
                    "Loader projection must be idempotent");
            require(raw.at("content") == item.at("value").dump(), "Projection changed UI/DB structured JSON");
        }
        historical.insert(historical.begin(), json{{"role", "assistant"}, {"tool_calls", calls}});
        auto context = historical;
        sessions_v2::detail::project_tool_messages_for_model(context, rules);
        for (std::size_t i = 0; i < results.size(); ++i)
        {
            const auto& name = results.at(i).at("name").get_ref<const std::string&>();
            const auto text = context.at(i + 1).at("content").get<std::string>();
            const auto marker = name + "\nFull result and tool schemas (JSON):\n";
            require(text.starts_with(marker) &&
                        json::parse(text.substr(marker.size())) == results.at(i).at("value"),
                    "Restored loader history lost original result or schema");
        }
        const auto once = context;
        sessions_v2::detail::project_tool_messages_for_model(context, rules);
        require(context == once, "Restored projection must not duplicate text");
        require(historical.at(1).at("content") == results.at(0).at("value").dump(),
                "Restoring model context modified DB history");
        {
            // Production configs/tool_results.json recognizes the Execute
            // result and projects its modelText. The raw
            // provider/DB result is kept intact, including child identity.
            const auto model_text =
                std::string("Execute\n") +
                json({{"results",
                       json::array(
                           {{{"id", "1"}, {"tool", "read"}, {"result", {{"results", json::array()}}}}})}})
                    .dump(2);
            const json payload{
                {"results",
                 json::array(
                     {{{"id", "1"}, {"tool", "read"}, {"value", json::object()}, {"error", nullptr}}})},
                {"modelText", model_text}};
            const json raw{{"role", "tool"}, {"tool_call_id", "execute-1"}, {"content", payload.dump()}};
            auto projected = raw;
            sessions_v2::detail::project_tool_result_for_model(projected, rules, &model_protocol::tool_results::project);
            require(projected.at("content") == model_text,
                    "Production tool_results DSL did not extract Execute modelText");
            require(raw.at("content") == payload.dump(),
                    "Model-only Execute projection altered raw provider/DB result");
        }
        std::cout << "ToolCatalog/legacy Load/LoadTool/LoadMcp model-only JSON and restore projection PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
