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
} // namespace

int main()
{
    try
    {
        using nlohmann::json;
        namespace tool = model_protocol::tool_results;

        const json config = {
            {"rules",
             json::array({{{"when", json::array({{{"path", json::array({"ok"})}, {"equals", true}}})},
                           {"text", json::array({"output"})}}})},
            {"remove_fields", json::array({"private"})}};

        auto checked = tool::validate(config);
        require(static_cast<bool>(checked), "valid configuration rejected");
        auto matched = tool::project(config, R"({"ok":true,"output":"result text","private":"hidden"})");
        require(static_cast<bool>(matched) && *matched.value == "result text", "matching projection changed");

        const std::string unmatched = R"({"ok":false,"private":"hidden","nested":{"private":"secret"}})";
        auto cleaned = tool::project(config, unmatched);
        require(static_cast<bool>(cleaned), "redaction projection failed");
        auto projected = json::parse(*cleaned.value);
        require(!projected.contains("private") && !projected["nested"].contains("private"),
                "recursive removed fields leaked");

        const std::string non_json = "keep these raw bytes \xff";
        auto raw = tool::project(config, non_json);
        require(static_cast<bool>(raw) && *raw.value == non_json,
                "non-JSON content must preserve original bytes");

        auto unchanged = tool::project(config, R"({"ok":false,"other":1})");
        require(static_cast<bool>(unchanged) && *unchanged.value == R"({"ok":false,"other":1})",
                "unmodified JSON bytes changed");

        auto missing = tool::project(config, R"({"ok":true})");
        require(missing.error && missing.error->operation == "project_tool_result" &&
                    missing.error->type == "validation_error" &&
                    missing.error->data.at(0).at("missing") == true,
                "matched missing text error changed");

        auto invalid = tool::validate(json::object());
        require(invalid.error && invalid.error->operation == "validate_tool_result_rules" &&
                    invalid.error->type == "validation_error",
                "invalid config error changed");
        auto rejected = tool::project(json::object(), R"({"ok":true})");
        require(rejected.error && rejected.error->operation == invalid.error->operation &&
                    rejected.error->type == invalid.error->type,
                "project must preserve validation error");

        auto tagged_config = config;
        tagged_config["format"] = "tagged_text_v1";
        tagged_config["remove_fields"] = json::array();
        const json nested = {
            {"results",
             json::array(
                 {{{"ok", true},
                   {"value",
                    {{"output", "line 1\r\nline 2 <foo>&\""}, {"exitCode", 7}, {"nullValue", nullptr}}}},
                  {{"ok", false},
                   {"error", {{"type", "system_error"}, {"data", json::array({{{"code", 17}}})}}}}})},
            {"terminalOutput", "\x1b[31mfail"}};
        auto tagged = tool::project(tagged_config, nested.dump());
        require(tagged &&
                    tagged.value->find("<tool_result format=\"tagged_text_v1\" type=\"object\">") == 0 &&
                    tagged.value->find("<item index=\"1\" type=\"object\">") != std::string::npos &&
                    tagged.value->find("<exitCode type=\"number\">7</exitCode>") != std::string::npos &&
                    tagged.value->find("<nullValue type=\"null\">null</nullValue>") != std::string::npos &&
                    tagged.value->find("line 1&#13;\nline 2 &lt;foo&gt;&amp;&quot;") != std::string::npos &&
                    tagged.value->find("encoding=\"json\"") != std::string::npos,
                "tagged text lost nested result data, types or escaped multiline output");
        auto tagged_again = tool::project(tagged_config, *tagged.value);
        require(tagged_again && *tagged_again.value == *tagged.value, "tagged projection must be idempotent");
        auto invalid_format = tagged_config;
        invalid_format["format"] = "unknown";
        require(!tool::validate(invalid_format), "unknown formatting mode must be rejected");

        // Dynamically loaded MCP tools are not a fixed closed set. The fallback
        // must preserve useful nested titles/URLs/version and image dimensions
        // without exposing Session transport identifiers or the tool-call schema.
        auto concise = config;
        concise["format"] = "concise_text_v1";
        concise["rules"] = json::array();
        // Execute's provider result wraps one or more independent native results.
        // A parent's raw JSON modelText must not hide the child's concise output.
        const json read_result{
            {"results", json::array({{{"ok", true},
                                      {"error", nullptr},
                                      {"value",
                                       {{"modelText", "<path>D:/repo/a.txt</path>\n1: hello"},
                                        {"output", "unformatted raw read"}}}}})}};
        const json execute_children =
            json::array({{{"id", "read-1"}, {"tool", "read"}, {"result", read_result}},
                         {{"id", "ext-2"},
                          {"tool", "ExtensionList"},
                          {"result", json::array({{{"id", "github"}, {"name", "GitHub"}}})}}});
        const json execute_value{{"results", execute_children},
                                 {"modelText", json{{"results", execute_children}}.dump(2)}};
        const json execute_result{
            {"results", json::array({{{"ok", true}, {"error", nullptr}, {"value", execute_value}}})}};
        auto with_selector = concise;
        with_selector["rules"] =
            json::array({{{"when", json::array({{{"path", json::array({"results"})}, {"length", 1}},
                                                {{"path", json::array({"results", 0, "value", "modelText"})},
                                                 {"type", "string"}}})},
                          {"text", json::array({"results", 0, "value", "modelText"})}}});
        auto execute_text = tool::project(with_selector, execute_result.dump());
        require(execute_text &&
                    execute_text.value->find("[read-1] read\n<path>D:/repo/a.txt</path>\n1: hello") == 0 &&
                    execute_text.value->find("[ext-2] ExtensionList") != std::string::npos &&
                    execute_text.value->find("GitHub") != std::string::npos &&
                    execute_text.value->find("unformatted raw read") == std::string::npos &&
                    execute_text.value->find("\"modelText\"") == std::string::npos,
                "Execute batch must project each child's compact text, even with a parent modelText rule");
        const auto once = *execute_text.value;
        auto again = tool::project(with_selector, once);
        require(again && *again.value == once, "Execute projected text must be idempotent");
        auto single = execute_result;
        single["results"][0]["value"]["results"] = json::array({execute_children.at(0)});
        auto single_text = tool::project(with_selector, single.dump());
        require(single_text && *single_text.value == "[read-1] read\n<path>D:/repo/a.txt</path>\n1: hello",
                "Single-child Execute should use the same concise text format as batches");
        // Only the screenshot text and attachment marker belong in the
        // model-facing text; Session preserves the real image as input_image.
        auto screenshot = execute_result;
        const json screenshot_native{
            {"results", json::array({{{"ok", true},
                                      {"error", nullptr},
                                      {"value",
                                       {{"modelText", "window: 123\nscreenshot captured"},
                                        {"internal", "unneeded"}}}}})}};
        screenshot["results"][0]["value"]["results"] = json::array(
            {{{"id", "screenshot-1"},
              {"tool", "ComputerScreenshotWindow"},
              {"result", json::array({{{"type", "input_text"}, {"text", screenshot_native.dump()}},
                                      {{"type", "input_image"}, {"attached", true}}})}}});
        auto screenshot_text = tool::project(with_selector, screenshot.dump());
        require(screenshot_text &&
                    screenshot_text.value->find("window: 123\nscreenshot captured") != std::string::npos &&
                    screenshot_text.value->find("[image attached]") != std::string::npos &&
                    screenshot_text.value->find("\"input_image\"") == std::string::npos &&
                    screenshot_text.value->find("unneeded") == std::string::npos,
                "Screenshot batch must project native text while leaving the image as a separate attachment");
        const json mcp_child = json::array(
            {{{"id", "mcp-1"},
              {"tool", "mcp_example"},
              {"result", json{{"content", json::array({{{"type", "text"}, {"text", "MCP message"}}})}}}}});
        auto mcp_batch = execute_result;
        mcp_batch["results"][0]["value"]["results"] = mcp_child;
        auto mcp_text = tool::project(with_selector, mcp_batch.dump());
        require(mcp_text && mcp_text.value->find("[mcp-1] mcp_example") == 0 &&
                    mcp_text.value->find("MCP message") != std::string::npos,
                "MCP batch must remain readable text without MCP-specific rules");
        // A native permission denial must arrive with its ORIGINAL HHError,
        // including the subsystem that rejected the network operation. Never
        // silently reduce it to a generic message or timeout substitute.
        const json native_error{
            {"source", "account_sandbox"},
            {"operation", "network_connect"},
            {"type", "permission_denied"},
            {"message", "Network access denied by PSEC"},
            {"data", json::array({{{"win32_code", 10013}, {"endpoint", "registry.npmjs.org"}}})},
            {"causes", json::array({{{"source", "windows"},
                                     {"operation", "connect"},
                                     {"type", "win32_error"},
                                     {"message", "WSAEACCES"},
                                     {"data", json::array({{{"code", 10013}}})},
                                     {"causes", json::array()}}})}};
        const json rejected_native{
            {"results", json::array({{{"ok", false}, {"value", nullptr}, {"error", native_error}}})}};
        auto native_text = tool::project(concise, rejected_native.dump());
        require(native_text && native_text.value->find("account_sandbox") != std::string::npos &&
                    native_text.value->find("network_connect") != std::string::npos &&
                    native_text.value->find("WSAEACCES") != std::string::npos &&
                    native_text.value->find("10013") != std::string::npos &&
                    native_text.value->find("causes") != std::string::npos,
                "Tool projection discarded original native network-denial error fields");
        const json rejected_execute{{"status", "error"},
                                    {"error",
                                     {{"source", "sessions_v2"},
                                      {"operation", "execute"},
                                      {"type", "validation_error"},
                                      {"message", "Extension tools require a separate Execute batch"},
                                      {"data", json::array()},
                                      {"causes", json::array()}}}};
        const auto execute_error_text = tool::project(concise, rejected_execute.dump());
        require(execute_error_text && execute_error_text.value->starts_with("status: error\n") &&
                    execute_error_text.value->find("source: sessions_v2\n") != std::string::npos &&
                    execute_error_text.value->find("operation: execute\n") != std::string::npos &&
                    execute_error_text.value->find("type: validation_error\n") != std::string::npos &&
                    execute_error_text.value->find(
                        "message: Extension tools require a separate Execute batch\n") != std::string::npos &&
                    execute_error_text.value->find('{') == std::string::npos,
                "Standard failed tool result was sent to model as raw JSON instead of concise text");
        const auto projected_again = tool::project(concise, *execute_error_text.value);
        require(projected_again && *projected_again.value == *execute_error_text.value,
                "Failed tool result projection must be idempotent");
        const json mcp = {
            {"call_id", "private-call"},
            {"version", 1},
            {"tool", {{"function", {{"name", "mcp_dynamic"}}}}},
            {"results",
             json::array(
                 {{{"ok", true},
                   {"error", nullptr},
                   {"value",
                    {{"title", "Useful document"},
                     {"url", "https://docs.example.org/item"},
                     {"version", "v3"},
                     {"tool", "next_tool"},
                     {"metadata", {{"width", 1280}, {"height", 720}, {"transportId", "internal-route"}}},
                     {"sessionId", "internal-session"}}}}})}};
        auto summarized = tool::project(concise, mcp.dump());
        require(summarized && summarized.value->find("Useful document") != std::string::npos &&
                    summarized.value->find("https://docs.example.org/item") != std::string::npos &&
                    summarized.value->find("next_tool") != std::string::npos &&
                    summarized.value->find("v3") != std::string::npos &&
                    summarized.value->find("1280") != std::string::npos &&
                    summarized.value->find("internal-route") == std::string::npos &&
                    summarized.value->find("internal-session") == std::string::npos &&
                    summarized.value->find("private-call") == std::string::npos,
                "Concise MCP fallback dropped useful data or leaked transport fields");

        std::cout << "model protocol tool results tests passed\n";
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
