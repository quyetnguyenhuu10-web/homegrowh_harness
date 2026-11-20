#include <model_text/model_text.h>
#include <model_text/contains_image.h>
#include <context/tool_result_projection.h>
#include <nlohmann/json.hpp>

#include <fstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <iostream>

namespace
{
using nlohmann::json;
void check(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
} // namespace

int main()
{
    try
    {
        const json native{
            {"results",
             json::array({{{"ok", true},
                           {"error", nullptr},
                           {"value", {{"modelText", "a\nb"}, {"output", "not the model text"}}}}})}};
        for (std::string_view tool :
             {"read", "write", "edit_file", "web", "TerminalRun", "TerminalInput", "TerminalManager",
              "TerminalList", "TerminalKill", "todowrite", "SessionPermissions", "RequestWorkspaceAccess",
              "ComputerScanWindows", "ComputerMovePoint", "ComputerListElements", "unknown_non_mcp"})
            check(sessions_v2::model_text::for_tool(tool, native) == "a\nb",
                  "Native modelText must take precedence for every text tool");
        check(sessions_v2::model_text::for_tool("mcp_native", native) == "a\nb",
              "MCP native modelText must take precedence over XML fallback");
        check(sessions_v2::model_text::for_tool("mcp_native", json{{"modelText", "direct native"}}) ==
                  "direct native",
              "MCP direct native modelText must remain verbatim");

        const json mcp{
            {"results",
             json::array({{{"ok", true},
                           {"error", nullptr},
                           {"value",
                            {{"content", json::array({{{"type", "text"}, {"text", "alpha"}},
                                                      {{"type", "text"}, {"text", "beta"}}})}}}}})}};
        check(sessions_v2::model_text::for_tool("mcp_external", mcp) ==
                  "<mcp_result>\n  <ok>\ntrue\n  </ok>\n  <content>\n"
                  "    <item index=\"0\">\nalpha\n    </item>\n"
                  "    <item index=\"1\">\nbeta\n    </item>\n"
                  "  </content>\n</mcp_result>\n",
              "Each MCP result/content part must have distinct XML boundaries");

        // The MCP tool result is a JSON string; content.text itself contains
        // another JSON document escaped by the outer serialization. It must
        // remain a single text field, not be decoded a second time.
        const auto inner_text = json{{"ok", true}, {"content", "embedded"}}.dump();
        const json original_mcp{{"content", json::array({{{"type", "text"}, {"text", inner_text}}})},
                                {"isError", false}};
        const auto tool_result_text = original_mcp.dump();
        const auto raw_mcp = json::parse(tool_result_text);
        const auto raw_text = sessions_v2::model_text::for_tool("mcp_external", raw_mcp);
        check(raw_text == "<mcp_result>\n  <content>\n" + inner_text +
                              "\n  </content>\n  <isError>\nfalse\n  </isError>\n</mcp_result>\n",
              "MCP must preserve the escaped JSON field as one text value");
        check(raw_text.find("<ok>") == std::string::npos,
              "Do not recursively decode JSON inside MCP text fields");

        const json extra{{"content", json::array({{{"type", "text"}, {"text", "done"}}})},
                         {"isError", false},
                         {"metadata", {{"count", 2}, {"finished", true}}}};
        check(sessions_v2::model_text::for_tool("mcp_external", extra) ==
                  "<mcp_result>\n  <content>\ndone\n  </content>\n"
                  "  <isError>\nfalse\n  </isError>\n  <metadata>\n"
                  "    <count>\n2\n    </count>\n"
                  "    <finished>\ntrue\n    </finished>\n"
                  "  </metadata>\n</mcp_result>\n",
              "Each MCP field, including nested non-text fields, needs its own XML element");

        // Real file content can mix prose, JSON, XML-like closing tags and
        // literal entities. Boundaries must remain unambiguous and the text
        // must be recoverable by decoding XML entities, not by parsing JSON.
        const std::string file_text = "Configuration file\n{\"speed\":120}\n</content> & <robot>\nfinish";
        const json file_result{{"content", json::array({{{"type", "text"}, {"text", file_text}}})},
                               {"isError", false}};
        const auto file_model_text = sessions_v2::model_text::for_tool("mcp_external", file_result);
        check(file_model_text == "<mcp_result>\n  <content>\nConfiguration file\n{\"speed\":120}\n"
                                 "&lt;/content&gt; &amp; &lt;robot&gt;\nfinish\n  </content>\n"
                                 "  <isError>\nfalse\n  </isError>\n</mcp_result>\n",
              "File text must stay within one XML element with escaped XML delimiters");

        const json windows_text{
            {"content", json::array({{{"type", "text"}, {"text", "line one\r\nline two"}}})}};
        check(sessions_v2::model_text::for_tool("mcp_external", windows_text) ==
                  "<mcp_result>\n  <content>\nline one&#13;\nline two\n  </content>\n</mcp_result>\n",
              "Windows CRLF must remain recoverable through the XML encoding");

        const json trailing_newline{
            {"content", json::array({{{"type", "text"}, {"text", "first line\nsecond line\n"}}})}};
        check(sessions_v2::model_text::for_tool("mcp_external", trailing_newline) ==
                  "<mcp_result>\n  <content>\nfirst line\nsecond line\n"
                  "  </content>\n</mcp_result>\n",
              "An existing trailing newline must not gain a second blank line");

        const json direct_content{{"content", "raw file text"}};
        check(sessions_v2::model_text::for_tool("mcp_external", direct_content) ==
                  "<mcp_result>\n  <content>\nraw file text\n"
                  "  </content>\n</mcp_result>\n",
              "Direct MCP content strings must also put boundaries on separate lines");

        const json unexpected_parts{
            {"content", json::array({{{"type", 4}, {"text", "unexpected type"}},
                                     {{"type", "image"}, {"data", "private-image-bytes"}}})}};
        const auto parts_text = sessions_v2::model_text::for_tool("mcp_external", unexpected_parts);
        check(parts_text.find("<type>\n4\n") != std::string::npos &&
                  parts_text.find("[image attachment]") != std::string::npos &&
                  parts_text.find("private-image-bytes") == std::string::npos,
              "Unknown parts must remain formatted, while binary image content stays out of model text");

        const json exotic{{"invalid key", "plain"}, {"x&y", "A&B"}};
        const auto exotic_text = sessions_v2::model_text::for_tool("mcp_external", exotic);
        check(exotic_text.find("<field name=\"invalid key\">\nplain\n  </field>") != std::string::npos &&
                  exotic_text.find("<field name=\"x&amp;y\">\nA&amp;B\n  </field>") != std::string::npos,
              "Invalid XML field names must use an escaped name attribute");

        const json scalar_types{{"emptyArray", json::array()},
                                {"emptyObject", json::object()},
                                {"nullField", nullptr},
                                {"count", 12},
                                {"enabled", true},
                                {"items", json::array({"text", 7, false})}};
        const auto scalar_text = sessions_v2::model_text::for_tool("mcp_external", scalar_types);
        check(scalar_text.find("<count>\n12\n  </count>") != std::string::npos &&
                  scalar_text.find("<enabled>\ntrue\n  </enabled>") != std::string::npos &&
                  scalar_text.find("<nullField>\nnull\n  </nullField>") != std::string::npos &&
                  scalar_text.find("<emptyArray>\n  </emptyArray>") != std::string::npos &&
                  scalar_text.find("<emptyObject>\n  </emptyObject>") != std::string::npos &&
                  scalar_text.find("<item index=\"0\">\ntext\n    </item>") != std::string::npos &&
                  scalar_text.find("<item index=\"1\">\n7\n    </item>") != std::string::npos &&
                  scalar_text.find("<item index=\"2\">\nfalse\n    </item>") != std::string::npos,
              "Every field and array item must use a dedicated XML value block");

        const json failure{{"status", "error"},
                           {"error",
                            {{"source", "sandbox"},
                             {"operation", "write"},
                             {"type", "permission_denied"},
                             {"message", "Access denied"},
                             {"data", json::array({{{"path", "D:/blocked"}}})},
                             {"causes", json::array()}}}};
        const auto error = sessions_v2::model_text::for_tool("mcp_external", failure);
        check(error.find("<source>\nsandbox\n") != std::string::npos &&
                  error.find("Access denied") != std::string::npos &&
                  error.find("D:/blocked") != std::string::npos,
              "Error detail must remain available to model");

        const json image =
            json::array({{{"type", "input_text"}, {"text", "image metadata"}},
                         {{"type", "input_image"}, {"image_url", "data:image/png;base64,ABCD"}}});
        check(sessions_v2::model_text::contains_image(image),
              "Image-bearing result must bypass modelText conversion");
        check(!sessions_v2::model_text::contains_image(native), "Ordinary tool result is not an image");

        json catalog{{"role", "tool"},
                     {"tool_call_id", "catalog"},
                     {"content", json{{"definitions", json::array({{{"name", "read"}}})}}.dump()}};
        check(sessions_v2::model_text::project_named("ToolCatalog", catalog) &&
                  catalog.at("content").get<std::string>().find("Full result and tool schemas") !=
                      std::string::npos,
              "ToolCatalog must preserve complete tool definitions in readable model text");
        check(!sessions_v2::model_text::project_named("ToolCatalog", catalog),
              "Already rendered text must remain stable");

        // Restored history must run the same MCP renderer before the generic
        // tool-result DSL. The original DB/UI payload is not modified.
        std::ifstream rules_file(HH_TOOL_RESULT_RULES);
        check(static_cast<bool>(rules_file), "Missing tool-result DSL fixture");
        const auto rules = json::parse(rules_file);
        json history = json::array(
            {{{"role", "assistant"},
              {"tool_calls", json::array({{{"id", "mcp-call"},
                                           {"function", {{"name", "mcp_external"}, {"arguments", "{}"}}}}})}},
             {{"role", "tool"}, {"tool_call_id", "mcp-call"}, {"content", tool_result_text}}});
        const auto raw_copy = history;
        sessions_v2::detail::project_tool_messages_for_model(history, rules);
        check(history.at(1).at("content") == raw_text && raw_copy.at(1).at("content") == tool_result_text,
              "MCP history must be projected while the original structured result remains available");
        sessions_v2::detail::project_tool_messages_for_model(history, rules);
        check(history.at(1).at("content") == raw_text,
              "Already projected MCP text must not be formatted twice");

        // A completed Execute batch carries per-child MCP modelText in the
        // existing DSL-selected field; replay must preserve it verbatim.
        const auto execute_text = "[mcp-1] mcp_external\n" + raw_text;
        const json execute_envelope{
            {"results",
             json::array({{{"ok", true},
                           {"error", nullptr},
                           {"value", {{"results", json::array()}, {"modelText", execute_text}}}}})}};
        json execute_history = json::array(
            {{{"role", "assistant"},
              {"tool_calls", json::array({{{"id", "execute-call"},
                                           {"function", {{"name", "Execute"}, {"arguments", "{}"}}}}})}},
             {{"role", "tool"}, {"tool_call_id", "execute-call"}, {"content", execute_envelope.dump()}}});
        sessions_v2::detail::project_tool_messages_for_model(execute_history, rules);
        check(execute_history.at(1).at("content") == execute_text,
              "Execute MCP history must preserve its authoritative text through the DSL");

        std::cout << "MODEL_TEXT_PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
