#include <model_protocol>

#include <stdexcept>
#include <string>
#include <iostream>

namespace
{
    void require(bool condition, const char* message)
    {
        if (!condition)
            throw std::runtime_error(message);
    }
}

int main()
{
    using nlohmann::json;
    namespace tool = model_protocol::tool_results;

    const json config = {
        {"rules", json::array({
            {
                {"when", json::array({{{"path", json::array({"ok"})}, {"equals", true}}})},
                {"text", json::array({"output"})}
            }
        })},
        {"remove_fields", json::array({"private"})}
    };

    auto checked = tool::validate(config);
    require(static_cast<bool>(checked), "valid configuration rejected");
    auto matched = tool::project(config,
        R"({"ok":true,"output":"result text","private":"hidden"})");
    require(static_cast<bool>(matched) && *matched.value == "result text",
        "matching projection changed");

    const std::string unmatched = R"({"ok":false,"private":"hidden","nested":{"private":"secret"}})";
    auto cleaned = tool::project(config, unmatched);
    require(static_cast<bool>(cleaned), "redaction projection failed");
    auto projected = json::parse(*cleaned.value);
    require(!projected.contains("private")
            && !projected["nested"].contains("private"),
        "recursive removed fields leaked");

    const std::string non_json = "keep these raw bytes \xff";
    auto raw = tool::project(config, non_json);
    require(static_cast<bool>(raw) && *raw.value == non_json,
        "non-JSON content must preserve original bytes");

    auto unchanged = tool::project(config, R"({"ok":false,"other":1})");
    require(static_cast<bool>(unchanged)
            && *unchanged.value == R"({"ok":false,"other":1})",
        "unmodified JSON bytes changed");

    auto missing = tool::project(config, R"({"ok":true})");
    require(missing.error && missing.error->operation == "project_tool_result"
            && missing.error->type == "validation_error"
            && missing.error->data.at(0).at("missing") == true,
        "matched missing text error changed");

    auto invalid = tool::validate(json::object());
    require(invalid.error
            && invalid.error->operation == "validate_tool_result_rules"
            && invalid.error->type == "validation_error",
        "invalid config error changed");
    auto rejected = tool::project(json::object(), R"({"ok":true})");
    require(rejected.error && rejected.error->operation == invalid.error->operation
            && rejected.error->type == invalid.error->type,
        "project must preserve validation error");

    auto tagged_config = config;
    tagged_config["format"] = "tagged_text_v1";
    tagged_config["remove_fields"] = json::array();
    const json nested = {
        {"results", json::array({
            {{"ok", true}, {"value", {{"output", "line 1\r\nline 2 <foo>&\""},
                {"exitCode", 7}, {"nullValue", nullptr}}}},
            {{"ok", false}, {"error", {{"type", "system_error"},
                {"data", json::array({{{"code", 17}}})}}}}
        })}, {"terminalOutput", "\x1b[31mfail"}
    };
    auto tagged = tool::project(tagged_config, nested.dump());
    require(tagged && tagged.value->find("<tool_result format=\"tagged_text_v1\" type=\"object\">") == 0
            && tagged.value->find("<item index=\"1\" type=\"object\">") != std::string::npos
            && tagged.value->find("<exitCode type=\"number\">7</exitCode>") != std::string::npos
            && tagged.value->find("<nullValue type=\"null\">null</nullValue>") != std::string::npos
            && tagged.value->find("line 1&#13;\nline 2 &lt;foo&gt;&amp;&quot;") != std::string::npos
            && tagged.value->find("encoding=\"json\"") != std::string::npos,
        "tagged text lost nested result data, types or escaped multiline output");
    auto tagged_again = tool::project(tagged_config, *tagged.value);
    require(tagged_again && *tagged_again.value == *tagged.value,
        "tagged projection must be idempotent");
    auto invalid_format = tagged_config;
    invalid_format["format"] = "unknown";
    require(!tool::validate(invalid_format), "unknown formatting mode must be rejected");

    // Dynamically loaded MCP tools are not a fixed closed set. The fallback
    // must preserve useful nested titles/URLs/version and image dimensions
    // without exposing Session transport identifiers or the tool-call schema.
    auto concise = config;
    concise["format"] = "concise_text_v1";
    concise["rules"] = json::array();
    const json mcp = {
        {"call_id", "private-call"}, {"version", 1},
        {"tool", {{"function", {{"name", "mcp_dynamic"}}}}},
        {"results", json::array({{{"ok", true}, {"error", nullptr},
            {"value", {{"title", "Useful document"},
                {"url", "https://docs.example.org/item"},
                {"version", "v3"}, {"tool", "next_tool"},
                {"metadata", {{"width", 1280}, {"height", 720},
                    {"transportId", "internal-route"}}},
                {"sessionId", "internal-session"}}}}})}
    };
    auto summarized = tool::project(concise, mcp.dump());
    require(summarized && summarized.value->find("Useful document") != std::string::npos
            && summarized.value->find("https://docs.example.org/item") != std::string::npos
            && summarized.value->find("next_tool") != std::string::npos
            && summarized.value->find("v3") != std::string::npos
            && summarized.value->find("1280") != std::string::npos
            && summarized.value->find("internal-route") == std::string::npos
            && summarized.value->find("internal-session") == std::string::npos
            && summarized.value->find("private-call") == std::string::npos,
        "Concise MCP fallback dropped useful data or leaked transport fields");

    std::cout << "model protocol tool results tests passed\n";
}
