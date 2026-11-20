#include <context/tool_result_projection.h>
#include <model_text/model_text.h>
#include <model_text/contains_image.h>
#include <tool/terminal/result_text.h>
#include <model_protocol>
#include <model_protocol>
#include <util/build_protocol_request.h>
#include <util/build_transcript.h>
#include <util/native_response_replay.h>

#include <nlohmann/json.hpp>

#include <iostream>
#include <fstream>
#include <chrono>
#include <filesystem>
#include <vector>
#include <stdexcept>
#include <string>
#include <string_view>
#include <initializer_list>

namespace
{
using nlohmann::json;

json load_rules()
{
    std::ifstream file(HH_TOOL_RESULT_RULES);
    if (!file)
        throw std::runtime_error("Cannot open tool result rules");
    // Retain the existing strict legacy-extraction conformance cases;
    // production tagged-text behavior is checked independently below.
    auto rules = json::parse(file);
    rules.erase("format");
    rules["remove_fields"] = json::array({"ansiOutput", "terminalOutput"});
    return rules;
}

void require(bool value, const char* message)
{
    if (!value)
        throw std::runtime_error(message);
}

void require_absent(const std::string& text, std::initializer_list<std::string_view> forbidden)
{
    for (const auto value : forbidden)
        if (text.find(value) != std::string::npos)
            throw std::runtime_error("Model-facing result leaked: " + std::string(value));
}

json shell_result()
{
    const json content = {
        {"call_id", "call_shell"},
        {"tool", {{"function", {{"name", "Shell"}}}}},
        {"results",
         json::array(
             {{{"ok", true},
               {"error", nullptr},
               {"value",
                {{"output", "RED"},
                 {"ansiOutput", "\x1b[31mRED\x1b[0m"},
                 {"metadata",
                  {{"output", "RED"}, {"terminalOutput", "\x1b[31mRED\x1b[0m"}, {"exitCode", 0}}}}}}})}};
    return {{"role", "tool"}, {"tool_call_id", "call_shell"}, {"content", content.dump()}};
}

json read_result()
{
    const json content = {
        {"title", "D:/repo/src/config.json"},
        {"output", "<path>D:/repo/src/config.json</path>\n1: {\"enabled\": true}\n2: {\"retries\": 3}"},
        {"metadata", {{"truncated", false}}}};
    return {{"role", "tool"}, {"tool_call_id", "call_read"}, {"content", content.dump()}};
}

json executable_read_result()
{
    const json content = {
        {"call_id", "call_read"},
        {"results", json::array({{{"error", nullptr},
                                  {"ok", true},
                                  {"value",
                                   {{"metadata", {{"truncated", false}}},
                                    {"output", "<path>D:/tools/tool_test_hello.txt</path>\n1: Xin chào!"},
                                    {"title", "D:/tools/tool_test_hello.txt"}}}}})},
        {"tool", {{"function", {{"name", "read"}}}}},
        {"version", 1}};
    return {{"role", "tool"}, {"tool_call_id", "call_read"}, {"content", content.dump()}};
}
} // namespace

int main()
{
    try
    {
        const auto rules = load_rules();
        std::ifstream deployed_file(HH_TOOL_RESULT_RULES);
        require(static_cast<bool>(deployed_file), "Cannot load production tool result rules");
        const auto deployed = json::parse(deployed_file);
        {
            // Every non-image tool is projected through a named owner. A
            // native modelText must be used verbatim, not reconstructed from
            // the structured UI/DB result or JSON-escaped.
            const json native = {
                {"results",
                 json::array({{{"ok", true},
                               {"error", nullptr},
                               {"value", {{"modelText", "first\nsecond"}, {"output", "ignored"}}}}})}};
            for (std::string_view name :
                 {"read", "write", "edit_file", "web", "TerminalRun", "TerminalInput", "TerminalManager",
                  "TerminalList", "TerminalKill", "todowrite", "SessionPermissions", "RequestWorkspaceAccess",
                  "ComputerScanWindows", "ComputerGetWindow", "ComputerMovePoint", "mcp_example"})
            {
                require(sessions_v2::model_text::for_tool(name, native) == "first\nsecond",
                        "Named modelText renderer did not preserve native plain text");
            }
            const json missing_text = {
                {"results",
                 json::array({{{"ok", true}, {"error", nullptr}, {"value", {{"output", "real output"}}}}})}};
            require(sessions_v2::model_text::for_tool("ComputerListElements", missing_text) == "real output",
                    "Missing native modelText was not created");
            const json mcp_text = {
                {"results",
                 json::array(
                     {{{"ok", true},
                       {"error", nullptr},
                       {"value",
                        {{"isError", false},
                         {"content", json::array({{{"type", "text"}, {"text", "MCP result line 1"}},
                                                  {{"type", "text"}, {"text", "MCP result line 2"}}})}}}}})}};
            const auto mcp_rendered = sessions_v2::model_text::for_tool("mcp_unknown", mcp_text);
            const auto first_part = mcp_rendered.find("MCP result line 1");
            const auto second_part = mcp_rendered.find("MCP result line 2");
            require(mcp_rendered.starts_with("<mcp_result>\n") &&
                        mcp_rendered.ends_with("</mcp_result>\n") &&
                        mcp_rendered.find("<content>") != std::string::npos &&
                        first_part != std::string::npos && second_part != std::string::npos &&
                        first_part < second_part &&
                        mcp_rendered.find(R"("type":"text")") == std::string::npos,
                    "MCP result lost ordered text parts or rendered raw JSON instead of structured text");
            const json error = {{"status", "error"},
                                {"error",
                                 {{"source", "sandbox"},
                                  {"operation", "write"},
                                  {"type", "permission_denied"},
                                  {"message", "Access denied"},
                                  {"data", json::array({{{"path", "D:/blocked"}}})},
                                  {"causes", json::array()}}}};
            const auto failed = sessions_v2::model_text::for_tool("mcp_example", error);
            require(failed.starts_with("<mcp_result>\n") &&
                        failed.find("<source>") != std::string::npos &&
                        failed.find("sandbox") != std::string::npos &&
                        failed.find("<message>") != std::string::npos &&
                        failed.find("Access denied") != std::string::npos &&
                        failed.find("D:/blocked") != std::string::npos,
                    "MCP/unknown tool XML lost the original HHError fields");
            const json image_parts =
                json::array({{{"type", "input_text"}, {"text", "metadata"}},
                             {{"type", "input_image"}, {"image_url", "data:image/png;base64,ABC"}}});
            require(sessions_v2::model_text::contains_image(image_parts),
                    "Image tool result must bypass text-only modelText");
            require(!sessions_v2::model_text::contains_image(native),
                    "Text-only result was treated as multimodal");
        }
        {
            // Execute's authoritative modelText must win over any text
            // re-created by walking the child record envelope.
            const json execute = {
                {"results",
                 json::array({{{"ok", true},
                               {"error", nullptr},
                               {"value",
                                {{"modelText", "[1] read\nfull native text"},
                                 {"results", json::array({{{"id", "1"},
                                                           {"tool", "read"},
                                                           {"result", {{"output", "different"}}}}})}}}}})}};
            json message{{"role", "tool"}, {"tool_call_id", "execute"}, {"content", execute.dump()}};
            sessions_v2::detail::project_tool_result_for_model(message, deployed, &model_protocol::tool_results::project);
            require(message.at("content") == "[1] read\nfull native text",
                    "Execute replaced modelText with generic child JSON projection");
        }
        {
            // Restored DB conversations still contain original Host JSON.
            // Correlate each result with its assistant call and project ONLY
            // the model copy, preserving the original rows and exact call IDs.
            const auto calls =
                json::array({{{"id", "e-list"},
                              {"type", "function"},
                              {"function", {{"name", "ExtensionList"}, {"arguments", "{}"}}}},
                             {{"id", "e-deploy"},
                              {"type", "function"},
                              {"function", {{"name", "ExtensionDeploy"}, {"arguments", "{}"}}}},
                             {{"id", "e-open"},
                              {"type", "function"},
                              {"function", {{"name", "ExtensionOpen"}, {"arguments", "{}"}}}}});
            json history =
                json::array({{{"role", "assistant"}, {"tool_calls", calls}},
                             {{"role", "tool"},
                              {"tool_call_id", "e-list"},
                              {"content", json::array({{{"id", "hello"},
                                                        {"name", "Example"},
                                                        {"version", "2.4"},
                                                        {"installed", false},
                                                        {"view", "right.panel"}}})
                                              .dump()}},
                             {{"role", "tool"},
                              {"tool_call_id", "e-deploy"},
                              {"content", json({{"extensionId", "hello"},
                                                {"published", true},
                                                {"installed", false},
                                                {"entries", json::array()}})
                                              .dump()}},
                             {{"role", "tool"},
                              {"tool_call_id", "e-open"},
                              {"content", json({{"extensionId", "hello"}, {"opened", true}}).dump()}},
                             {{"role", "user"}, {"content", "still here"}}});
            const auto raw_history = history;
            sessions_v2::detail::project_tool_messages_for_model(history, deployed);
            require(history.at(1).at("content").get<std::string>().find(
                        "ExtensionList\nextensions: 1\n- hello | Example | version 2.4 | not installed") == 0,
                    "Restored ExtensionList history did not become concise, readable text");
            require(history.at(2).at("content").get<std::string>().find(
                        "ExtensionDeploy\nextensionId: hello\npublished: true\ninstalled: false\n") == 0,
                    "Restored ExtensionDeploy history lost its publish-only status");
            require(history.at(3).at("content").get<std::string>().find(
                        "ExtensionOpen\nextensionId: hello\nopened: true\n") == 0,
                    "Restored ExtensionOpen history did not show successful activation");
            require(history.at(4) == raw_history.at(4) && history.at(0) == raw_history.at(0),
                    "Restored extension projection changed non-tool or assistant call records");
            const auto first_projection = history;
            sessions_v2::detail::project_tool_messages_for_model(history, deployed);
            require(history == first_projection,
                    "Extension model text was not idempotent on a second restore");
            require(raw_history.at(1).at("content").get<std::string>().find("installed") != std::string::npos,
                    "Model projection mutated the raw DB event fixture");
        }
        {
            auto tagged = deployed;
            require(tagged.at("format") == "concise_text_v1",
                    "Production DSL must emit concise model-facing text");
            // Tagged projection is retained as an explicitly selected legacy
            // format; the production rules below exercise concise_text_v1.
            tagged["format"] = "tagged_text_v1";
            const auto original = shell_result();
            auto projected = original;
            sessions_v2::detail::project_tool_result_for_model(projected, tagged, &model_protocol::tool_results::project);
            const auto text = projected.at("content").get<std::string>();
            require(text.find("<tool_result format=\"tagged_text_v1\" type=\"object\">") == 0 &&
                        text.find("<call_id type=\"string\">call_shell</call_id>") != std::string::npos &&
                        text.find("<exitCode type=\"number\">0</exitCode>") != std::string::npos &&
                        text.find("<ansiOutput type=\"string\" encoding=\"json\">") != std::string::npos,
                    "Explicit legacy tagged projection must retain scalar and presentation fields");
            sessions_v2::detail::project_tool_result_for_model(projected, tagged, &model_protocol::tool_results::project);
            require(projected.at("content") == text, "Tagged text must not be projected twice");
            require(original == shell_result(), "Tagged projection modified the original event");
            auto multiple = executable_read_result();
            auto raw = json::parse(multiple.at("content").get<std::string>());
            raw["results"].push_back({{"ok", false},
                                      {"error",
                                       {{"source", "tool_runtime"},
                                        {"message", "failed"},
                                        {"data", json::array({{{"index", 1}}})}}},
                                      {"value", nullptr}});
            multiple["content"] = raw.dump();
            sessions_v2::detail::project_tool_result_for_model(multiple, tagged, &model_protocol::tool_results::project);
            const auto batch = multiple.at("content").get<std::string>();
            require(batch.find("<item index=\"1\" type=\"object\">") != std::string::npos &&
                        batch.find("<message type=\"string\">failed</message>") != std::string::npos &&
                        batch.find("<index type=\"number\">1</index>") != std::string::npos,
                    "Failed results and indexed error data were dropped from model text");
            const json image = {{"type", "input_image"}, {"image_url", "data:image/png;base64,ABCDEFG"}};
            json multimodal = {
                {"role", "tool"},
                {"tool_call_id", "call_camera"},
                {"content",
                 json::array({{{"type", "input_text"},
                               {"text", json({{"status", "ok"}, {"width", 640}, {"height", 480}}).dump()}},
                              image})}};
            sessions_v2::detail::project_tool_result_for_model(multimodal, tagged, &model_protocol::tool_results::project);
            require(multimodal.at("content")[0].at("text").get<std::string>().find(
                        "<width type=\"number\">640</width>") != std::string::npos &&
                        multimodal.at("content")[1] == image,
                    "Multimodal metadata must become tagged text without damaging image bytes");
        }
        {
            // Real image results contain binary data URLs as distinct parts.
            // The projection may rewrite adjacent metadata, including more
            // than one text part, but each original image part must survive
            // exactly (and must never appear in model-facing text).
            const std::string png_bytes = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHw"
                                          "AFAAH/iZk9HQAAAABJRU5ErkJggg==";
            const std::string other_bytes = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
            const json images = json::array(
                {{{"type", "input_image"}, {"image_url", "data:image/png;base64," + png_bytes}},
                 {{"type", "input_image"}, {"image_url", "data:image/webp;base64," + other_bytes}}});
            const json source = {
                {"role", "tool"},
                {"tool_call_id", "call_two_screenshots"},
                {"content", json::array({{{"type", "input_text"},
                                          {"text", json({{"path", "D:/images/fixture.png"},
                                                         {"mime_type", "image/png"},
                                                         {"width", 320},
                                                         {"height", 200}})
                                                       .dump()}},
                                         images[0],
                                         {{"type", "input_text"},
                                          {"text", json({{"observation_id", "observation-42"},
                                                         {"cursor", {{"x", 5}, {"y", 12}}}})
                                                       .dump()}},
                                         images[1]})}};
            json messages =
                json::array({source, {{"role", "user"}, {"content", "User history must remain unchanged"}}});
            sessions_v2::detail::project_tool_messages_for_model(messages, deployed);
            require(messages.at(0).at("content").is_array() && messages.at(0).at("content").size() == 4 &&
                        messages.at(0).at("content").at(1) == images.at(0) &&
                        messages.at(0).at("content").at(3) == images.at(1),
                    "Session projection changed an image part or its original bytes");
            const std::string text_1 = messages.at(0).at("content").at(0).at("text");
            const std::string text_2 = messages.at(0).at("content").at(2).at("text");
            require(text_1.find("D:/images/fixture.png") != std::string::npos &&
                        text_1.find("320") != std::string::npos &&
                        text_2.find("observation-42") != std::string::npos,
                    "Image-related model metadata lost its source, dimensions, or observation");
            require_absent(text_1 + text_2, {png_bytes, other_bytes, "data:image/", "data_base64"});
            require(messages.at(1) ==
                        json({{"role", "user"}, {"content", "User history must remain unchanged"}}),
                    "Projection modified a non-tool message");
            const json projected_once = messages;
            sessions_v2::detail::project_tool_messages_for_model(messages, deployed);
            require(messages == projected_once, "Repeated image projection changed text or bytes");
            require(source.at("content").at(1) == images.at(0) && source.at("content").at(3) == images.at(1),
                    "Model projection mutated original tool event history");
        }
        {
            // Exercise the deployed concise format through Session V2's actual
            // model-request projection. Correlation remains in the event only.
            const auto check_deployed = [&](const json& event)
            {
                auto projected = event;
                sessions_v2::detail::project_tool_result_for_model(projected, deployed, &model_protocol::tool_results::project);
                require(projected.at("content").is_string(), "Production projection must return model text");
                const auto text = projected.at("content").get<std::string>();
                sessions_v2::detail::project_tool_result_for_model(projected, deployed, &model_protocol::tool_results::project);
                require(projected.at("content") == text,
                        "Production text must be stable across repeated projection");
                return text;
            };
            const auto read = check_deployed(executable_read_result());
            require(read.find("D:/tools/tool_test_hello.txt") != std::string::npos &&
                        read.find("1: Xin chào!") != std::string::npos,
                    "Native read model text lost its path or numbered contents");
            require_absent(
                read, {"call_read", "<call_id", "<tool", "<metadata", "<version", "<truncated", "<title"});

            const auto shell = check_deployed(shell_result());
            require(shell.find("RED") != std::string::npos, "Shell model text lost plain output");
            require_absent(shell,
                           {"call_shell", "ansiOutput", "terminalOutput", "<call_id", "<tool", "\x1b[31m"});

            const json native_failed = json::parse(R"({
                "call_id": "hidden-failure-70",
                "results": [{"ok": false, "value": null, "error": {
                    "source": "tools", "operation": "write", "type": "io_error",
                    "message": "Cannot write D:/repo/locked.txt",
                    "data": [{"path": "D:/repo/locked.txt"}],
                    "causes": [{"source": "filesystem", "operation": "open",
                        "type": "permission_denied", "message": "EACCES: access denied",
                        "data": [{"nativeCode": 13}], "causes": []}]
                }}]
            })");
            const json failure_event = {
                {"role", "tool"}, {"tool_call_id", "failure-70"}, {"content", native_failed.dump()}};
            const auto failure = check_deployed(failure_event);
            require(failure.find("D:/repo/locked.txt") != std::string::npos &&
                        (failure.find("permission_denied") != std::string::npos ||
                         failure.find("EACCES: access denied") != std::string::npos),
                    "Native error must retain its file path and diagnostic cause");
            require_absent(failure, {"hidden-failure-70", "<call_id"});

            const json native_multiple = json::parse(R"({
                "call_id": "hidden-multi-call",
                "results": [
                    {"ok": true, "error": null, "value": {
                        "filePath": "D:/repo/a.txt", "output": "1: alpha",
                        "sessionId": "hidden-session-292",
                        "transportId": "hidden-transport-292", "status": "read"
                    }},
                    {"ok": false, "value": null, "error": {
                        "source": "tools", "operation": "read", "type": "io_error",
                        "message": "Could not read D:/repo/missing.txt",
                        "data": [{"path": "D:/repo/missing.txt"}],
                        "causes": [{"source": "filesystem", "operation": "open",
                            "type": "file_not_found", "message": "ENOENT: missing.txt",
                            "data": [], "causes": []}]
                    }}
                ]
            })");
            const json multiple_event = {
                {"role", "tool"}, {"tool_call_id", "call-multiple"}, {"content", native_multiple.dump()}};
            const auto multiple = check_deployed(multiple_event);
            require(multiple.find("D:/repo/a.txt") != std::string::npos &&
                        multiple.find("1: alpha") != std::string::npos &&
                        multiple.find("D:/repo/missing.txt") != std::string::npos &&
                        multiple.find("ENOENT: missing.txt") != std::string::npos &&
                        multiple.find("D:/repo/a.txt") < multiple.find("D:/repo/missing.txt"),
                    "Native multi-result fallback lost file ordering or diagnostic causes");
            require_absent(multiple, {"hidden-multi-call", "hidden-session-292", "hidden-transport-292"});
        }
        {
            // Stateless Responses must not discard executed calls when an
            // SSE transport only supplies partial opaque output. Otherwise
            // the following model Request receives orphan tool results and
            // repeats the same function call.
            const json native =
                json::array({{{"type", "reasoning"},
                              {"id", "rs_1"},
                              {"encrypted_content", "ciphertext"},
                              {"summary", json::array()}},
                             {{"type", "message"},
                              {"phase", "commentary"},
                              {"role", "assistant"},
                              {"content", json::array({{{"type", "output_text"}, {"text", "working"}}})}}});
            const json call = {{"id", "call_1"},
                               {"type", "function"},
                               {"function", {{"name", "read"}, {"arguments", "{}"}}}};
            const json approved =
                json::array({{{"role", "assistant"}, {"tool_calls", json::array({call})}},
                             {{"role", "tool"}, {"tool_call_id", "call_1"}, {"content", "ok"}}});
            auto replay = sessions_v2::detail::native_response_replay(native, approved);
            require(replay.size() == 4 &&
                        replay[0].at("response_item").at("encrypted_content") == "ciphertext" &&
                        replay[1].at("response_item").at("phase") == "commentary" &&
                        replay[2].at("tool_calls")[0].at("id") == "call_1" &&
                        replay[3].at("tool_call_id") == "call_1",
                    "Partial Responses output dropped native reasoning or an executed tool call");
            std::ifstream history_file(
                std::filesystem::path(HH_TOOL_RESULT_RULES).parent_path().parent_path() /
                "lib/model_protocol/src/history/openai.json");
            if (!history_file)
                throw std::runtime_error("Missing Responses history fixture");
            const auto converted =
                model_protocol::history::convert(json::parse(history_file), "responses", replay);
            require(converted && converted.value->size() == 4 &&
                        converted.value->at(0).at("encrypted_content") == "ciphertext" &&
                        converted.value->at(1).at("phase") == "commentary" &&
                        converted.value->at(2).at("call_id") == "call_1" &&
                        converted.value->at(3).at("call_id") == "call_1",
                    "Responses history conversion broke phase, ciphertext or tool-result pairing");
        }
        auto original = shell_result();
        auto for_model = original;
        sessions_v2::detail::project_tool_result_for_model(for_model, rules, &model_protocol::tool_results::project);

        const json event_payload = json::parse(original.at("content").get<std::string>());
        const json model_payload = json::parse(for_model.at("content").get<std::string>());
        const auto& full = event_payload.at("results").at(0).at("value");
        const auto& projected = model_payload.at("results").at(0).at("value");

        require(full.at("ansiOutput") == "\x1b[31mRED\x1b[0m", "Original event lost ANSI output");
        require(full.at("metadata").contains("terminalOutput"), "Original event lost legacy ANSI output");
        require(!projected.contains("ansiOutput"), "Model can see ANSI output");
        require(!projected.at("metadata").contains("terminalOutput"), "Model can see legacy ANSI output");
        require(projected.at("output") == "RED", "Plain output must remain visible to model");
        require(projected.at("metadata").at("exitCode") == 0, "Tool result metadata was altered");
        require(for_model.at("tool_call_id") == original.at("tool_call_id"), "Tool correlation changed");
        require(model_payload.at("tool") == event_payload.at("tool"), "Model-facing tool identity changed");
        require(model_protocol::context_usage::estimate(json::array({for_model})) <
                    model_protocol::context_usage::estimate(json::array({original})),
                "Model usage estimate still includes display data");

        const json plain = {{"role", "tool"}, {"content", "not json"}};
        const json assistant = {{"role", "assistant"}, {"content", original.at("content")}};
        json history = json::array({original, plain, assistant});
        sessions_v2::detail::project_tool_messages_for_model(history, rules);
        require(history.at(0) == for_model, "Restored DB tool history was not projected");
        require(history.at(1) == plain, "Non-JSON tool result changed");
        require(history.at(2) == assistant, "Non-tool assistant message changed");

        sessions_v2::detail::project_tool_messages_for_model(history, rules);
        require(history.at(0) == for_model, "Repeated projection changed the result");
        require(original == shell_result(), "Original event/result was modified by projection");

        auto original_read = read_result();
        auto read_for_model = original_read;
        sessions_v2::detail::project_tool_result_for_model(read_for_model, rules, &model_protocol::tool_results::project);

        require(original_read.at("content").is_string(), "Original read result content is not a string");
        require(read_for_model.at("content") ==
                    "<path>D:/repo/src/config.json</path>\n1: {\"enabled\": true}\n2: {\"retries\": 3}",
                "Model must receive read output as plain text");
        require(original_read == read_result(), "Original read event/result was modified by projection");

        auto original_executable_read = executable_read_result();
        auto executable_read_for_model = original_executable_read;
        sessions_v2::detail::project_tool_result_for_model(executable_read_for_model, rules, &model_protocol::tool_results::project);
        require(executable_read_for_model.at("content") ==
                    "<path>D:/tools/tool_test_hello.txt</path>\n1: Xin chào!",
                "Model must receive executable read output as plain text");
        require(original_executable_read == executable_read_result(),
                "Original executable read event/result was modified by projection");

        // A batch read keeps its per-file structured results in Session's event,
        // while the model receives the exact unescaped, ordered file contents.
        const std::string batch_text = "<path>D:/repo/a.txt</path>\n<type>file</type>\n<content>\n"
                                       "1: first\n2: second\n</content>\n\n"
                                       "<path>D:/repo/b.txt</path>\n<type>file</type>\n<content>\n"
                                       "1: ầ\n</content>";
        const json batch_value = {
            {"ok", true},
            {"modelText", batch_text},
            {"results", json::array({{{"ok", true}, {"filePath", "D:/repo/a.txt"}, {"output", "one"}},
                                     {{"ok", true}, {"filePath", "D:/repo/b.txt"}, {"output", "two"}}})}};
        const json batch_envelope = {
            {"results", json::array({{{"ok", true}, {"error", nullptr}, {"value", batch_value}}})}};
        const json batch_event = {
            {"role", "tool"}, {"tool_call_id", "batch-read"}, {"content", batch_envelope.dump()}};
        auto batch_model = batch_event;
        sessions_v2::detail::project_tool_result_for_model(batch_model, rules, &model_protocol::tool_results::project);
        require(batch_model.at("content") == batch_text,
                "Batch read must become raw multiline text in model context");
        sessions_v2::detail::project_tool_result_for_model(batch_model, rules, &model_protocol::tool_results::project);
        require(batch_model.at("content") == batch_text, "Batch read text projection must be idempotent");
        require(batch_event.at("content") == batch_envelope.dump(),
                "Batch read projection must not alter the structured UI tool result");
        auto deployed_batch = batch_event;
        sessions_v2::detail::project_tool_result_for_model(deployed_batch, deployed, &model_protocol::tool_results::project);
        require(deployed_batch.at("content") == batch_text,
                "Production projection must preserve batch read boundaries and literal line breaks");
        require_absent(deployed_batch.at("content").get<std::string>(),
                       {"batch-read", "<call_id", "<tool", "<metadata"});

        // A failed file in the same batch is a tool-runtime error, but the
        // successful file text and a per-path failure still reach the model.
        const std::string partial_text =
            batch_text + "\n\n<path>D:/repo/missing.txt</path>\n<error>not found</error>";
        const json partial_error = {{"source", "tool_runtime"},
                                    {"operation", "invoke"},
                                    {"type", "dependency_error"},
                                    {"message", "Tool result entry failed"},
                                    {"data", json::array({{{"modelText", partial_text},
                                                           {"failed_result_indexes", json::array({2})}}})},
                                    {"causes", json::array()}};
        const json partial_envelope = {
            {"results", json::array({{{"ok", false}, {"error", partial_error}, {"value", nullptr}}})}};
        const json partial_event = {
            {"role", "tool"}, {"tool_call_id", "batch-mixed"}, {"content", partial_envelope.dump()}};
        auto partial_model = partial_event;
        sessions_v2::detail::project_tool_result_for_model(partial_model, rules, &model_protocol::tool_results::project);
        require(partial_model.at("content") == partial_text,
                "Failed read batch must preserve ordered model text and error paths");
        require(partial_event.at("content") == partial_envelope.dump(),
                "Failed read batch must keep native error details in UI history");
        auto deployed_partial = partial_event;
        sessions_v2::detail::project_tool_result_for_model(deployed_partial, deployed, &model_protocol::tool_results::project);
        require(deployed_partial.at("content") == partial_text,
                "Production partial read must retain ordered successes and the missing file path");
        require_absent(deployed_partial.at("content").get<std::string>(),
                       {"batch-mixed", "failed_result_indexes", "<call_id"});

        // Batch write uses the same explicit modelText projection: each path
        // is readable to the model without JSON-escaped newlines or file content.
        const std::string write_text = "<path>D:/repo/a.txt</path>\nWrote file successfully.\n\n"
                                       "<path>D:/repo/b.txt</path>\nWrote file successfully.";
        const json write_value = {{"ok", true},
                                  {"modelText", write_text},
                                  {"results", json::array({{{"filePath", "D:/repo/a.txt"}, {"ok", true}},
                                                           {{"filePath", "D:/repo/b.txt"}, {"ok", true}}})}};
        const json write_envelope = {
            {"results", json::array({{{"ok", true}, {"error", nullptr}, {"value", write_value}}})}};
        const json write_event = {
            {"role", "tool"}, {"tool_call_id", "batch-write"}, {"content", write_envelope.dump()}};
        auto write_model = write_event;
        sessions_v2::detail::project_tool_result_for_model(write_model, rules, &model_protocol::tool_results::project);
        require(write_model.at("content") == write_text,
                "Batch write must reach the model as ordered plain text");
        sessions_v2::detail::project_tool_result_for_model(write_model, rules, &model_protocol::tool_results::project);
        require(write_model.at("content") == write_text, "Batch write model projection must be idempotent");
        require(write_event.at("content") == write_envelope.dump(),
                "Batch write UI/history must retain original per-file outcomes");
        auto deployed_write = write_event;
        sessions_v2::detail::project_tool_result_for_model(deployed_write, deployed, &model_protocol::tool_results::project);
        require(deployed_write.at("content") == write_text,
                "Production write result must retain per-file paths and status");
        require_absent(deployed_write.at("content").get<std::string>(),
                       {"batch-write", "<call_id", "<tool", "<version"});

        const std::string write_partial_text =
            "<path>D:/repo/a.txt</path>\nWrote file successfully.\n\n"
            "<path>D:/repo/b.txt</path>\n<error>Permission denied</error>\n\n"
            "<path>D:/repo/a.txt</path>\nWrote file successfully.";
        const json write_error = {
            {"source", "tool_runtime"},
            {"operation", "invoke"},
            {"type", "dependency_error"},
            {"message", "Tool result entry failed"},
            {"data",
             json::array(
                 {{{"modelText", write_partial_text},
                   {"successful_results",
                    json::array({{{"index", 0}, {"result", {{"filePath", "D:/repo/a.txt"}, {"ok", true}}}},
                                 {{"index", 2}, {"result", {{"filePath", "D:/repo/a.txt"}, {"ok", true}}}}})},
                   {"failed_result_indexes", json::array({1})}}})},
            {"causes", json::array()}};
        const json write_partial_envelope = {
            {"results", json::array({{{"ok", false}, {"error", write_error}, {"value", nullptr}}})}};
        const json write_partial_event = {{"role", "tool"},
                                          {"tool_call_id", "batch-write-mixed"},
                                          {"content", write_partial_envelope.dump()}};
        auto write_partial_model = write_partial_event;
        sessions_v2::detail::project_tool_result_for_model(write_partial_model, rules, &model_protocol::tool_results::project);
        require(write_partial_model.at("content") == write_partial_text,
                "Failed write batch must project successes and errors in order");
        require(write_partial_event.at("content") == write_partial_envelope.dump(),
                "Failed write batch must preserve full structured UI error");
        auto deployed_write_partial = write_partial_event;
        sessions_v2::detail::project_tool_result_for_model(deployed_write_partial, deployed, &model_protocol::tool_results::project);
        require(deployed_write_partial.at("content") == write_partial_text,
                "Production partial write must retain successful paths and permission error");

        // TerminalManager preserves structured metadata for the renderer, but
        // the existing read rule must give the model real newline characters.
        const std::string manager_text =
            "terminalId: term-123\ncommands: 1\n\ncommandId: 000001\n"
            "command: bun test\nstatus: completed\nfinish reason: null\n"
            "logPath: D:/hhdatabase/repo/chat/terminal_logs/term-123/000001.log\n";
        const json manager_value = {{"terminalId", "term-123"},
                                    {"commands", json::array({{{"commandId", "000001"},
                                                               {"command", "bun test"},
                                                               {"status", "completed"},
                                                               {"finishReason", nullptr}}})},
                                    {"title", "term-123"},
                                    {"metadata", {{"count", 1}}},
                                    {"output", manager_text}};
        const json manager_envelope = {
            {"results", json::array({{{"ok", true}, {"error", nullptr}, {"value", manager_value}}})}};
        json manager_event = {
            {"role", "tool"}, {"tool_call_id", "call_manager"}, {"content", manager_envelope.dump()}};
        auto manager_model = manager_event;
        sessions_v2::detail::project_tool_result_for_model(manager_model, rules, &model_protocol::tool_results::project);
        require(manager_model.at("content") == manager_text,
                "TerminalManager output must reach model as unescaped multiline text");
        require(json::parse(manager_event.at("content").get<std::string>())
                        .at("results")
                        .at(0)
                        .at("value")
                        .at("commands")
                        .size() == 1,
                "Original TerminalManager event must retain structured UI metadata");

        // Every Terminal tool must use the same event-vs-model separation as
        // ReadFile: native JSON remains available to the renderer, but the
        // model receives plain text with literal newlines (not JSON escapes).
        const auto check_terminal_text = [&](std::string_view name, json result, std::string_view expected)
        {
            sessions_v2::detail::format_terminal_result_for_model(name, result);
            const auto structured = result;
            json event{
                {"role", "tool"},
                {"tool_call_id", "call_terminal"},
                {"content",
                 json{{"results", json::array({{{"ok", true}, {"error", nullptr}, {"value", result}}})}}
                     .dump()}};
            auto projected_tool = event;
            sessions_v2::detail::project_tool_result_for_model(projected_tool, rules, &model_protocol::tool_results::project);
            const auto text = projected_tool.at("content").get<std::string>();
            require(text.find(expected) != std::string::npos,
                    "Terminal model-facing tool result did not contain expected plain text");
            require_absent(text, {"commandId:", "pty:", "createdAt:", "startedAt:", "finishedAt:",
                                  "timestamp:", "pid:"});
            require(text.find("\\n") == std::string::npos,
                    "Terminal model result contains JSON-escaped newlines");
            require(json::parse(event.at("content").get<std::string>()).at("results").at(0).at("value") ==
                        structured,
                    "Terminal projection mutated renderer's structured event");
            sessions_v2::detail::project_tool_result_for_model(projected_tool, rules, &model_protocol::tool_results::project);
            require(projected_tool.at("content") == text,
                    "Terminal model text is not stable under repeated projection");
            auto deployed_tool = event;
            sessions_v2::detail::project_tool_result_for_model(deployed_tool, deployed, &model_protocol::tool_results::project);
            require(deployed_tool.at("content") == text,
                    "Deployed C++ concise text differs from Terminal's modelText");
        };
        const json command{{"terminalId", "term-test"},
                           {"commandId", 7},
                           {"status", "exited"},
                           {"running", false},
                           {"pty", false},
                           {"exitCode", 9},
                           {"logPath", "D:/log/000007.log"},
                           {"createdAt", "unneeded-timestamp-77"},
                           {"stdout", "first\nsecond\n"},
                           {"stderr", "failed\n"},
                           {"output", "first\nsecond\nfailed\n"}};
        for (const auto* name : {"TerminalRun", "TerminalWrite"})
        {
            auto full = command;
            sessions_v2::detail::format_terminal_result_for_model(name, full);
            require(full.at("output") == command.at("output") && full.at("exitCode") == 9,
                    "Terminal formatter modified the raw process result");
            check_terminal_text(name, command, "stdout:\nfirst\nsecond\n");
            check_terminal_text(name, command, "stderr:\nfailed\n");
            check_terminal_text(name, command, "exitCode: 9\n");
            check_terminal_text(name, command, "status: exited\n");
        }
        {
            // Shell DSL convention: only the model sees stripped ANSI; the
            // structured result retained for DB, UI and events is untouched.
            json colored = command;
            colored["stdout"] = "\x1b[31mFAILED\x1b[0m\n";
            colored["stderr"] = "\x1b]0;build\x07\x1b[33mwarning\x1b[0m\n";
            for (const auto* name : {"TerminalRun", "TerminalWrite"})
            {
                auto result = colored;
                sessions_v2::detail::format_terminal_result_for_model(name, result);
                const auto model_text = result.at("modelText").get<std::string>();
                require(model_text.find("stdout:\nFAILED\n") != std::string::npos &&
                            model_text.find("stderr:\nwarning\n") != std::string::npos &&
                            model_text.find('\x1b') == std::string::npos,
                        "Pipe-based terminal model projection must not contain ANSI");
                require(result.at("stdout") == colored.at("stdout") &&
                            result.at("stderr") == colored.at("stderr"),
                        "Model ANSI filter modified raw stdout/stderr used by UI/events/DB");
            }
        }
        {
            json batch{{"terminalId", "term-test"},
                       {"batch", true},
                       {"status", "running"},
                       {"requested", 3},
                       {"started", 2},
                       {"runningCount", 1},
                       {"completedCount", 1},
                       {"failed", 1},
                       {"commands",
                        json::array({{{"index", 0},
                                      {"command", "echo ONE"},
                                      {"terminalId", "term-11"},
                                      {"status", "exited"},
                                      {"pty", false},
                                      {"exitCode", 0},
                                      {"stdout", "\x1b[32mONE\x1b[0m\n"},
                                      {"stderr", "\x1b[33mwarning\x1b[0m\n"},
                                      {"outputTruncated", true},
                                      {"logPath", "D:/log/000011.log"}},
                                     {{"index", 1},
                                      {"command", "echo TWO"},
                                      {"terminalId", "term-12"},
                                      {"status", "running"},
                                      {"pty", true},
                                      {"stdout", "\x1b[31mUNSAFE_PTY_OUTPUT\x1b[0m"},
                                      {"logPath", "D:/log/000012.log"}},
                                     {{"index", 2},
                                      {"command", "missing-exe"},
                                      {"status", "failed"},
                                      {"error",
                                       {{"type", "process_error"}, {"message", "Cannot start process"}}}}})}};
            sessions_v2::detail::format_terminal_result_for_model("TerminalRun", batch);
            const auto& model_text = batch.at("modelText").get_ref<const std::string&>();
            require(model_text.find("commands: 3\n\n--- command 1/3 ---\n") != std::string::npos &&
                        model_text.find("--- command 2/3 ---\n") != std::string::npos &&
                        model_text.find("--- command 3/3 ---\n") != std::string::npos &&
                        model_text.find("terminalId: term-11\nstatus: exited\n") != std::string::npos &&
                        model_text.find("stdout:\nONE\n") != std::string::npos &&
                        model_text.find("stderr:\nwarning\n") != std::string::npos &&
                        model_text.find('\x1b') == std::string::npos &&
                        model_text.find("Output truncated; read the command's logPath") !=
                            std::string::npos &&
                        model_text.find("terminalId: term-12\nstatus: running\n") != std::string::npos &&
                        model_text.find("command: missing-exe\nstatus: failed\n") != std::string::npos &&
                        model_text.find("error: process_error\nmessage: Cannot start process\n") !=
                            std::string::npos,
                    "Batch model result did not group status and output by terminalId");
            require(model_text.find("UNSAFE_PTY_OUTPUT") == std::string::npos,
                    "Terminal batch must not inject raw PTY output into the model result");
            require(batch.at("commands").size() == 3 &&
                        batch.at("commands").at(1).at("terminalId") == "term-12",
                    "Batch tool result mutated command identity/renderer metadata");
            require(batch.at("commands").at(0).at("stdout") == "\x1b[32mONE\x1b[0m\n",
                    "Batch model projection altered the original ANSI UI/DB/event output");
            const json batch_envelope{
                {"results", json::array({{{"ok", true}, {"error", nullptr}, {"value", batch}}})}};
            const json batch_event{{"role", "tool"},
                                   {"tool_call_id", "call_terminal_batch"},
                                   {"content", batch_envelope.dump()}};
            for (const auto* configuration : {&rules, &deployed})
            {
                auto projected = batch_event;
                sessions_v2::detail::project_tool_result_for_model(projected, *configuration, &model_protocol::tool_results::project);
                require(projected.at("content") == model_text,
                        "TerminalRun batch must reach provider as one ordered plain-text tool result");
                sessions_v2::detail::project_tool_result_for_model(projected, *configuration, &model_protocol::tool_results::project);
                require(projected.at("content") == model_text,
                        "TerminalRun batch projection must be idempotent");
            }
            require(
                json::parse(batch_event.at("content").get<std::string>()).at("results").at(0).at("value") ==
                    batch,
                "TerminalRun batch projection must preserve structured UI/event metadata");
            auto stdin_ack = json{
                {"terminalId", "term-test"}, {"action", "input"}, {"status", "queued"}, {"queuedBytes", 4}};
            sessions_v2::detail::format_terminal_result_for_model("TerminalInput", stdin_ack);
            const auto& acknowledgement = stdin_ack.at("modelText").get_ref<const std::string&>();
            require(acknowledgement.find("terminalId: term-test") != std::string::npos &&
                        acknowledgement.find("commandId") == std::string::npos &&
                        acknowledgement.find("status: queued") != std::string::npos &&
                        acknowledgement.find("queuedBytes: 4") != std::string::npos &&
                        acknowledgement.find("stdout") == std::string::npos,
                    "TerminalInput model projection must be an input-queue acknowledgement");
        }
        {
            // Network/sandbox failures are native errors, not a failed npm
            // exit code. Preserve their complete 6-field envelope in both
            // the per-command metadata and provider-visible text.
            const json underlying{{"source", "winsock"},
                                  {"operation", "connect"},
                                  {"type", "win32_error"},
                                  {"message", "WSAEACCES"},
                                  {"data", json::array({{{"code", 10013}}})},
                                  {"causes", json::array()}};
            const json failure{{"source", "account_sandbox"},
                               {"operation", "network"},
                               {"type", "permission_denied"},
                               {"message", "Network blocked by PSEC"},
                               {"data", json::array({{{"policy", "none"}}})},
                               {"causes", json::array({underlying})}};
            json batch{{"terminalId", "term-test"},
                       {"batch", true},
                       {"pty", false},
                       {"commands", json::array({{{"index", 0},
                                                  {"status", "failed"},
                                                  {"command", "npm install"},
                                                  {"error", failure}}})}};
            sessions_v2::detail::format_terminal_result_for_model("TerminalRun", batch);
            const auto& result = batch.at("modelText").get_ref<const std::string&>();
            require(batch.at("commands").at(0).at("error") == failure &&
                        result.find("originalError: " + failure.dump()) != std::string::npos &&
                        result.find("WSAEACCES") != std::string::npos,
                    "TerminalRun projection lost original network failure or nested causes");
        }
        const json status{{"terminalId", "term-test"}, {"commandId", 7}, {"running", true},
                          {"status", "running"},       {"pty", true},    {"logPath", "D:/log/000007.log"}};
        for (const auto* name : {"TerminalStatus", "TerminalKill", "TerminalClose"})
            check_terminal_text(name, status, "terminalId: term-test\n");
        check_terminal_text("TerminalStatus", status, "status: running\n");
        check_terminal_text(
            "TerminalList",
            {{"terminals",
              json::array(
                  {{{"terminalId", "term-1"}, {"status", "running"}, {"running", true}, {"pid", 10}},
                   {{"terminalId", "term-2"}, {"status", "exited"}, {"running", false}, {"pid", 20}}})}},
            "terminals: 2\n");
        check_terminal_text("TerminalList", {{"terminals", json::array()}}, "terminals: 0\n");
        check_terminal_text("TerminalManager", manager_value,
                            "commands: 1\n\ncommand: bun test\nstatus: completed\n");
        const json many_manager = {{"terminalIds", json::array({"term-a", "term-b"})},
                                   {"commands", json::array({{{"terminalId", "term-a"},
                                                              {"commandId", "000001"},
                                                              {"command", "echo A"},
                                                              {"status", "completed"},
                                                              {"exitCode", 0},
                                                              {"logPath", "D:/a.log"}},
                                                             {{"terminalId", "term-b"},
                                                              {"commandId", "000001"},
                                                              {"command", "echo B"},
                                                              {"status", "running"},
                                                              {"exitCode", nullptr},
                                                              {"logPath", "D:/b.log"}}})}};
        check_terminal_text("TerminalManager", many_manager,
                            "terminals: 2\ncommands: 2\n\nterminalId: term-a\ncommand: echo A\n");
        check_terminal_text("TerminalManager", many_manager,
                            "terminalId: term-b\ncommand: echo B\nstatus: running\n");
        auto native_failed_manager = manager_value;
        native_failed_manager["commands"][0]["status"] = "failed";
        native_failed_manager["commands"][0]["exitCode"] = 9;
        check_terminal_text("TerminalManager", native_failed_manager,
                            "command: bun test\nstatus: failed\nexitCode: 9\n");
        auto running_command = command;
        running_command["running"] = true;
        running_command["status"] = "running";
        running_command["exitCode"] = nullptr;
        check_terminal_text("TerminalRun", running_command, "status: running\n");
        // A finished command can return a nonzero process exit code without
        // turning the TerminalRun tool invocation into an error. The model
        // must see both the exit code and its useful diagnostic output.
        auto completed_nonzero = command;
        completed_nonzero["status"] = "exited";
        completed_nonzero["running"] = false;
        completed_nonzero["exitCode"] = 2;
        completed_nonzero["error"] = nullptr;
        completed_nonzero["pty"] = false;
        completed_nonzero["stdout"] = "pytest: collected 0 items / 1 error\n";
        completed_nonzero["stderr"] = "ImportError: DLL load failed\n";
        check_terminal_text("TerminalRun", completed_nonzero, "status: exited\nexitCode: 2\n");
        check_terminal_text("TerminalRun", completed_nonzero,
                            "stdout:\npytest: collected 0 items / 1 error\n");
        check_terminal_text("TerminalRun", completed_nonzero, "stderr:\nImportError: DLL load failed\n");
        auto failed_command = command;
        failed_command["error"] = {
            {"source", "account_sandbox"}, {"operation", "process"},
            {"type", "process_error"},     {"message", "Terminal process did not start"},
            {"data", json::array()},       {"causes", json::array()}};
        check_terminal_text("TerminalRun", failed_command,
                            "error: process_error\nmessage: Terminal process did not start\n");

        // Change every payload key AND its array position in data alone.
        const json renamed_rules = {
            {"rules",
             json::array({{{"when", json::array({{{"path", {"packets", 1, "success"}}, {"equals", true}}})},
                           {"text", {"packets", 1, "body", "bytes"}}}})},
            {"remove_fields", json::array({"paint"})}};
        const json renamed_payload = {
            {"packets",
             json::array(
                 {nullptr, {{"success", true}, {"body", {{"bytes", "first\n\nsecond\\n\"quoted\""}}}}})}};
        const auto renamed = model_protocol::tool_results::project(renamed_rules, renamed_payload.dump());
        require(renamed && *renamed.value == "first\n\nsecond\\n\"quoted\"",
                "Rule-selected field names, index, newlines and literal escapes must be preserved");

        auto unchanged = model_protocol::tool_results::project(rules, renamed_payload.dump());
        require(unchanged && *unchanged.value == renamed_payload.dump(),
                "Unconfigured payload paths must not be guessed");

        auto failed_payload = json::parse(original_executable_read.at("content").get<std::string>());
        const json native_error = {{"source", "tool"},
                                   {"operation", "read"},
                                   {"type", "system_error"},
                                   {"message", "native failure"},
                                   {"data", json::array({{{"code", 5}}})},
                                   {"causes", json::array()}};
        failed_payload["results"][0]["ok"] = false;
        failed_payload["results"][0]["error"] = native_error;
        auto failed = model_protocol::tool_results::project(rules, failed_payload.dump());
        require(failed && *failed.value == failed_payload.dump(),
                "Failed tool results and native errors must not be unwrapped");
        failed_payload["results"][0]["ok"] = true;
        auto inconsistent = model_protocol::tool_results::project(rules, failed_payload.dump());
        require(inconsistent && *inconsistent.value == failed_payload.dump(),
                "A non-null error must prevent successful text projection");

        auto multiple = json::parse(original_executable_read.at("content").get<std::string>());
        multiple["results"].push_back(multiple["results"][0]);
        auto multi = model_protocol::tool_results::project(rules, multiple.dump());
        require(multi && *multi.value == multiple.dump(), "Multiple results must not lose entries");

        auto wrong_type = renamed_payload;
        wrong_type["packets"][1]["body"]["bytes"] = 12;
        auto type_error = model_protocol::tool_results::project(renamed_rules, wrong_type.dump());
        require(!type_error && !type_error.value && type_error.error &&
                    type_error.error->source == "model_protocol" &&
                    type_error.error->operation == "project_tool_result" &&
                    type_error.error->type == "validation_error" && !type_error.error->data.empty(),
                "A matching rule with non-string text must return a structured failure");
        wrong_type["packets"][1]["body"].erase("bytes");
        require(!model_protocol::tool_results::project(renamed_rules, wrong_type.dump()),
                "Missing configured text must fail rather than guess another path");

        for (const auto& invalid : json::array(
                 {{{"rules", json::array()}, {"remove_fields", 7}},
                  {{"rules", json::array({{{"when", json::array()}, {"text", {"packets", -1}}}})},
                   {"remove_fields", json::array()}},
                  {{"rules", json::array({{{"when", json::array({{{"path", {"ok"}}, {"equalz", true}}})},
                                           {"text", {"output"}}}})},
                   {"remove_fields", json::array()}},
                  {{"rules", json::array()}, {"remove_fields", json::array()}, {"typo", true}}}))
        {
            auto rejected = model_protocol::tool_results::project(invalid, "ordinary text");
            require(!rejected && rejected.error->type == "validation_error",
                    "Malformed config must fail even with non-JSON content");
        }

        // Display-field names are also config data, not special cases in C++.
        const json sanitize_rules = {{"rules", json::array()}, {"remove_fields", {"paint"}}};
        const json decorated = {{"nested", json::array({{{"paint", "color"}, {"ansiOutput", "keep"}}})}};
        auto sanitized = model_protocol::tool_results::project(sanitize_rules, decorated.dump());
        require(sanitized && json::parse(*sanitized.value) ==
                                 json({{"nested", json::array({{{"ansiOutput", "keep"}}})}}),
                "Only configured presentation fields may be removed");

        // Tool-owned content passes through the existing history DSL verbatim.
        // Session neither inspects the tool name nor materializes image bytes.
        std::ifstream history_config_file(std::filesystem::path(HH_TOOL_RULES_DIR).parent_path() / "history" /
                                          "openai.json");
        require(static_cast<bool>(history_config_file), "Cannot load Responses history configuration");
        const json history_rules = json::parse(history_config_file);
        const json responses_protocol = {{"history_rules", history_rules},
                                         {"request",
                                          {{"endpoint", "responses"},
                                           {"input", "input"},
                                           {"context", "instructions"},
                                           {"tools", "responses"}}}};
        const std::string image_base64 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/qXcAAAAASUVORK5CYII=";
        const json image_parts =
            json::array({{{"type", "input_text"}, {"text", "image metadata"}},
                         {{"type", "input_image"}, {"image_url", "data:image/png;base64," + image_base64}}});
        const json tool_message = {
            {"role", "tool"}, {"tool_call_id", "call_image"}, {"content", image_parts}};
        const json image_history = json::array({tool_message});
        const auto request = sessions_v2::detail::build_protocol_request(
            responses_protocol, &model_protocol::history::convert, "vision-fixture", image_history, json::array(), "", json::object());
        require(request.at("input").at(0).at("type") == "function_call_output" &&
                    request.at("input").at(0).at("call_id") == "call_image" &&
                    request.at("input").at(0).at("output") == image_parts,
                "Existing DSL must route tool-owned content without transformation");
        require(image_history == json::array({tool_message}),
                "Session request assembly must not mutate tool history");
        const auto compacted = sessions_v2::detail::build_transcript(image_history);
        require(compacted && compacted.value->at("content").is_array(),
                "Compaction must pass real images as separate multimodal parts");
        const auto& parts = compacted.value->at("content");
        require(parts.size() == 2 && parts.at(0).at("type") == "input_text" &&
                    parts.at(1).at("type") == "input_image" &&
                    parts.at(1).at("image_url") == "data:image/png;base64," + image_base64,
                "Compaction must preserve image bytes without embedding them in transcript text");
        require(parts.at(0).at("text").get<std::string>().find(image_base64) == std::string::npos,
                "Compaction transcript must not serialize base64 image data");
        const json image_compaction_history = json::array({*compacted.value});
        const auto responses_compaction = sessions_v2::detail::build_protocol_request(
            responses_protocol, &model_protocol::history::convert, "vision-fixture", image_compaction_history, json::array(), "",
            json::object());
        require(responses_compaction.at("input").at(0).at("content").at(1).at("type") == "input_image",
                "Responses compaction must retain the native input_image DSL shape");
        json chat_compaction_protocol = responses_protocol;
        chat_compaction_protocol["request"] = {{"endpoint", "chat_completions"},
                                               {"input", "messages"},
                                               {"context", "system_message"},
                                               {"tools", "chat_completions"}};
        const auto chat_compaction = sessions_v2::detail::build_protocol_request(
            chat_compaction_protocol, &model_protocol::history::convert, "vision-fixture", image_compaction_history, json::array(), "",
            json::object());
        require(chat_compaction.at("messages").at(0).at("content").at(0).at("type") == "text" &&
                    chat_compaction.at("messages").at(0).at("content").at(1).at("type") == "image_url" &&
                    chat_compaction.at("messages").at(0).at("content").at(1).at("image_url").at("url") ==
                        "data:image/png;base64," + image_base64,
                "Chat compaction must convert multimodal parts through the vendor history DSL");

        // Canonical user image references stay small until an HTTP body is built.
        const auto image_root = std::filesystem::temp_directory_path() / "hh-session-user-image-fixture";
        std::filesystem::create_directories(image_root / "assets");
        const std::string asset_id(64, 'a');
        const std::string asset_bytes = std::string("\x89PNG\r\n\x1a\n", 8) + "image";
        {
            std::ofstream out(image_root / "assets" / (asset_id + ".png"), std::ios::binary);
            out.write(asset_bytes.data(), static_cast<std::streamsize>(asset_bytes.size()));
        }
        json asset_protocol = responses_protocol;
        asset_protocol["asset_root"] = image_root.string();
        const auto user_asset_history = json::array(
            {{{"role", "user"},
              {"content",
               json::array({{{"type", "input_text"}, {"text", "Phân tích ảnh"}},
                            {{"type", "input_image"}, {"image_url", "hhasset:" + asset_id + ".png"}}})}}});
        const auto user_responses =
            sessions_v2::detail::build_protocol_request(asset_protocol, &model_protocol::history::convert, "vision-fixture", user_asset_history,
                                                        json::array(), "", json::object(), {}, true);
        require(user_responses.at("input")
                    .at(0)
                    .at("content")
                    .at(1)
                    .at("image_url")
                    .get<std::string>()
                    .starts_with("data:image/png;base64,"),
                "Responses must materialize user image bytes before DSL conversion");
        require(user_asset_history.at(0).at("content").at(1).at("image_url") ==
                    "hhasset:" + asset_id + ".png",
                "HTTP materialization must not mutate canonical Session history");
        const auto model_asset_history = json::array(
            {{{"role", "assistant"},
              {"content",
               json::array({{{"type", "input_image"}, {"image_url", "hhasset:" + asset_id + ".png"}}})}}});
        const auto model_responses =
            sessions_v2::detail::build_protocol_request(asset_protocol, &model_protocol::history::convert, "vision-fixture", model_asset_history,
                                                        json::array(), "", json::object(), {}, true);
        // Responses replays a generated assistant image as a provider-native
        // image_generation_call, NOT an assistant input_image message.
        const auto& generated = model_responses.at("input").at(0);
        require(model_responses.at("input").size() == 1 && generated.at("type") == "image_generation_call" &&
                    generated.at("status") == "completed" &&
                    generated.at("id").get<std::string>().starts_with("ig_local_") &&
                    generated.at("result").is_string() &&
                    !generated.at("result").get_ref<const std::string&>().empty() &&
                    !generated.contains("role") &&
                    generated.at("result").get_ref<const std::string&>().find("data:") == std::string::npos,
                "Responses must replay a model-generated image as an image_generation_call with raw Base64");
        require(model_asset_history.at(0).at("content").at(0).at("image_url") ==
                    "hhasset:" + asset_id + ".png",
                "Model image bytes must not mutate canonical history");
        asset_protocol["request"] = chat_compaction_protocol["request"];
        const auto user_chat =
            sessions_v2::detail::build_protocol_request(asset_protocol, &model_protocol::history::convert, "vision-fixture", user_asset_history,
                                                        json::array(), "", json::object(), {}, true);
        require(user_chat.at("messages").at(0).at("content").at(1).at("type") == "image_url" &&
                    user_chat.at("messages")
                        .at(0)
                        .at("content")
                        .at(1)
                        .at("image_url")
                        .at("url")
                        .get<std::string>()
                        .starts_with("data:image/png;base64,"),
                "Chat Completions must materialize images then map them via DSL");
        const auto model_chat =
            sessions_v2::detail::build_protocol_request(asset_protocol, &model_protocol::history::convert, "vision-fixture", model_asset_history,
                                                        json::array(), "", json::object(), {}, true);
        require(model_chat.at("messages").at(0).at("role") == "assistant" &&
                    model_chat.at("messages").at(0).at("content").at(0).at("type") == "image_url" &&
                    model_chat.at("messages")
                        .at(0)
                        .at("content")
                        .at(0)
                        .at("image_url")
                        .at("url")
                        .get<std::string>()
                        .starts_with("data:image/png;base64,"),
                "Chat DSL must map restored model image to an assistant image_url");
        const auto text_only = sessions_v2::detail::build_protocol_request(
            asset_protocol, &model_protocol::history::convert, "text-fixture", user_asset_history, json::array(), "", json::object(), {}, false);
        require(text_only.at("messages").at(0).at("content").at(1).at("type") == "text",
                "Text-only models must not receive bytes from old image history");
        std::filesystem::remove_all(image_root);

        std::cout << "Session tool-result projection tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
