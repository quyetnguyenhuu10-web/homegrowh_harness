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

    std::cout << "model protocol tool results tests passed\n";
}
