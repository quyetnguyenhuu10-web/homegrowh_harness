#include <tool/tool_snapshot_parser.h>

#include <nlohmann/json.hpp>

#include <iostream>
#include <stdexcept>

namespace
{
    using nlohmann::json;

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    json definitions()
    {
        return json::array({
            {
                {"type", "function"},
                {"function", {
                    {"name", "glob"},
                    {"parameters", {
                        {"type", "object"},
                        {"additionalProperties", false},
                        {"properties", {
                            {"pattern", {{"type", "string"}, {"minLength", 1}}},
                            {"path", {{"type", "string"}}}
                        }},
                        {"required", json::array({"pattern"})}
                    }}
                }}
            },
            {
                {"type", "function"},
                {"function", {
                    {"name", "grep"},
                    {"parameters", {
                        {"type", "object"},
                        {"additionalProperties", false},
                        {"properties", {
                            {"pattern", {{"type", "string"}, {"minLength", 1}}},
                            {"path", {{"type", "string"}}},
                            {"include", {{"type", "string"}}}
                        }},
                        {"required", json::array({"pattern"})}
                    }}
                }}
            }
        });
    }
}

int main()
{
    try
    {
        const auto defs = definitions();

        const json partial_glob = {
            {"id", "call-glob"},
            {"type", "function"},
            {"function", {
                {"name", "glob"},
                {"arguments", R"({"pattern":"src/**/*.t)"}
            }}
        };
        const auto glob = sessions_v2::detail::parse_tool_snapshot(partial_glob, defs, 0);
        require(glob.has_value(), "Known glob call must produce a snapshot");
        require(glob->at("id") == "call-glob", "Snapshot must preserve provider call id");
        require(glob->at("type") == "function", "Snapshot type must be function");
        require(glob->at("function").at("name") == "glob", "Snapshot tool name mismatch");
        const auto glob_args = json::parse(glob->at("function").at("arguments").get<std::string>());
        require(glob_args.is_object(), "Snapshot arguments must be valid JSON object syntax");
        require(glob_args.at("pattern") == "src/**/*.t", "Partial string value must be preserved");
        require(!glob_args.contains("__pending__"), "Repair-only fields must not survive schema materialization");

        const json missing_required = {
            {"function", {
                {"name", "grep"},
                {"arguments", R"({"path":"D:/repo",)"}
            }}
        };
        const auto grep = sessions_v2::detail::parse_tool_snapshot(missing_required, defs, 7);
        require(grep.has_value(), "Known grep call must produce a snapshot");
        require(grep->at("id") == "snapshot-7", "Missing call id must get a stable snapshot id");
        const auto grep_args = json::parse(grep->at("function").at("arguments").get<std::string>());
        require(grep_args.at("path") == "D:/repo", "Known optional argument must be preserved");
        require(grep_args.contains("pattern") && grep_args.at("pattern").is_string(),
            "Required argument must be materialized with its schema type");
        require(!grep_args.at("pattern").get<std::string>().empty(),
            "minLength must be respected for synthesized strings");

        const json unknown = {
            {"function", {{"name", "not_registered"}, {"arguments", "{}"}}}
        };
        require(!sessions_v2::detail::parse_tool_snapshot(unknown, defs, 0).has_value(),
            "Unknown tool name must not produce a misleading snapshot");

        std::cout << "sessions_v2 tool snapshot parser tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
