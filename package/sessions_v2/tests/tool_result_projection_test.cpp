#include <context/tool_result_projection.h>
#include <model_protocol>
#include <model_protocol>
#include <util/build_protocol_request.h>
#include <util/build_transcript.h>

#include <nlohmann/json.hpp>

#include <iostream>
#include <fstream>
#include <chrono>
#include <filesystem>
#include <vector>
#include <stdexcept>
#include <string>

namespace
{
    using nlohmann::json;

    json load_rules()
    {
        std::ifstream file(HH_TOOL_RESULT_RULES);
        if (!file)
            throw std::runtime_error("Cannot open tool result rules");
        return json::parse(file);
    }

    void require(bool value, const char* message)
    {
        if (!value)
            throw std::runtime_error(message);
    }

    json shell_result()
    {
        const json content = {
            {"call_id", "call_shell"},
            {"tool", {{"function", {{"name", "Shell"}}}}},
            {"results", json::array({{
                {"ok", true},
                {"error", nullptr},
                {"value", {
                    {"output", "RED"},
                    {"ansiOutput", "\x1b[31mRED\x1b[0m"},
                    {"metadata", {
                        {"output", "RED"},
                        {"terminalOutput", "\x1b[31mRED\x1b[0m"},
                        {"exitCode", 0}
                    }}
                }}
            }})}
        };
        return {{"role", "tool"}, {"tool_call_id", "call_shell"}, {"content", content.dump()}};
    }

    json read_result()
    {
        const json content = {
            {"title", "D:/repo/src/config.json"},
            {"output", "<path>D:/repo/src/config.json</path>\n1: {\"enabled\": true}\n2: {\"retries\": 3}"},
            {"metadata", {{"truncated", false}}}
        };
        return {{"role", "tool"}, {"tool_call_id", "call_read"}, {"content", content.dump()}};
    }

    json executable_read_result()
    {
        const json content = {
            {"call_id", "call_read"},
            {"results", json::array({{
                {"error", nullptr},
                {"ok", true},
                {"value", {
                    {"metadata", {{"truncated", false}}},
                    {"output", "<path>D:/tools/tool_test_hello.txt</path>\n1: Xin chào!"},
                    {"title", "D:/tools/tool_test_hello.txt"}
                }}
            }})},
            {"tool", {{"function", {{"name", "read"}}}}},
            {"version", 1}
        };
        return {{"role", "tool"}, {"tool_call_id", "call_read"}, {"content", content.dump()}};
    }
}

int main()
{
    try
    {
        const auto rules = load_rules();
        auto original = shell_result();
        auto for_model = original;
        sessions_v2::detail::project_tool_result_for_model(for_model, rules);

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
        require(model_protocol::context_usage::estimate(json::array({for_model}))
            < model_protocol::context_usage::estimate(json::array({original})),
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
        sessions_v2::detail::project_tool_result_for_model(read_for_model, rules);

        require(original_read.at("content").is_string(), "Original read result content is not a string");
        require(read_for_model.at("content")
                    == "<path>D:/repo/src/config.json</path>\n1: {\"enabled\": true}\n2: {\"retries\": 3}",
            "Model must receive read output as plain text");
        require(original_read == read_result(), "Original read event/result was modified by projection");

        auto original_executable_read = executable_read_result();
        auto executable_read_for_model = original_executable_read;
        sessions_v2::detail::project_tool_result_for_model(executable_read_for_model, rules);
        require(executable_read_for_model.at("content")
                    == "<path>D:/tools/tool_test_hello.txt</path>\n1: Xin chào!",
            "Model must receive executable read output as plain text");
        require(original_executable_read == executable_read_result(),
            "Original executable read event/result was modified by projection");

        // TerminalManager preserves structured metadata for the renderer, but
        // the existing read rule must give the model real newline characters.
        const std::string manager_text =
            "terminalId: term-123\ncommands: 1\n\ncommandId: 000001\n"
            "command: bun test\nstatus: completed\nfinish reason: null\n"
            "logPath: D:/hhdatabase/repo/chat/terminal_logs/term-123/000001.log\n";
        const json manager_value = {
            {"terminalId", "term-123"},
            {"commands", json::array({{{"commandId", "000001"}, {"command", "bun test"},
                {"status", "completed"}, {"finishReason", nullptr}}})},
            {"title", "term-123"}, {"metadata", {{"count", 1}}},
            {"output", manager_text}
        };
        const json manager_envelope = {{"results", json::array({{
            {"ok", true}, {"error", nullptr}, {"value", manager_value}
        }})}};
        json manager_event = {{"role", "tool"}, {"tool_call_id", "call_manager"},
            {"content", manager_envelope.dump()}};
        auto manager_model = manager_event;
        sessions_v2::detail::project_tool_result_for_model(manager_model, rules);
        require(manager_model.at("content") == manager_text,
            "TerminalManager output must reach model as unescaped multiline text");
        require(json::parse(manager_event.at("content").get<std::string>())
                .at("results").at(0).at("value").at("commands").size() == 1,
            "Original TerminalManager event must retain structured UI metadata");

        // Change every payload key AND its array position in data alone.
        const json renamed_rules = {
            {"rules", json::array({{
                {"when", json::array({{{"path", {"packets", 1, "success"}}, {"equals", true}}})},
                {"text", {"packets", 1, "body", "bytes"}}
            }})},
            {"remove_fields", json::array({"paint"})}
        };
        const json renamed_payload = {{"packets", json::array({nullptr, {
            {"success", true}, {"body", {{"bytes", "first\n\nsecond\\n\"quoted\""}}}
        }})}};
        const auto renamed = model_protocol::tool_results::project(renamed_rules, renamed_payload.dump());
        require(renamed && *renamed.value == "first\n\nsecond\\n\"quoted\"",
            "Rule-selected field names, index, newlines and literal escapes must be preserved");

        auto unchanged = model_protocol::tool_results::project(rules, renamed_payload.dump());
        require(unchanged && *unchanged.value == renamed_payload.dump(),
            "Unconfigured payload paths must not be guessed");

        auto failed_payload = json::parse(original_executable_read.at("content").get<std::string>());
        const json native_error = {
            {"source", "tool"}, {"operation", "read"}, {"type", "system_error"},
            {"message", "native failure"}, {"data", json::array({{{"code", 5}}})},
            {"causes", json::array()}
        };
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
        require(!type_error && !type_error.value && type_error.error
            && type_error.error->source == "model_protocol"
            && type_error.error->operation == "project_tool_result"
            && type_error.error->type == "validation_error"
            && !type_error.error->data.empty(),
            "A matching rule with non-string text must return a structured failure");
        wrong_type["packets"][1]["body"].erase("bytes");
        require(!model_protocol::tool_results::project(renamed_rules, wrong_type.dump()),
            "Missing configured text must fail rather than guess another path");

        for (const auto& invalid : json::array({
            {{"rules", json::array()}, {"remove_fields", 7}},
            {{"rules", json::array({{{"when", json::array()}, {"text", {"packets", -1}}}})},
             {"remove_fields", json::array()}},
            {{"rules", json::array({{
                {"when", json::array({{{"path", {"ok"}}, {"equalz", true}}})}, {"text", {"output"}}
            }})}, {"remove_fields", json::array()}},
            {{"rules", json::array()}, {"remove_fields", json::array()}, {"typo", true}}
        }))
        {
            auto rejected = model_protocol::tool_results::project(invalid, "ordinary text");
            require(!rejected && rejected.error->type == "validation_error",
                "Malformed config must fail even with non-JSON content");
        }

        // Display-field names are also config data, not special cases in C++.
        const json sanitize_rules = {{"rules", json::array()}, {"remove_fields", {"paint"}}};
        const json decorated = {{"nested", json::array({{{"paint", "color"}, {"ansiOutput", "keep"}}})}};
        auto sanitized = model_protocol::tool_results::project(sanitize_rules, decorated.dump());
        require(sanitized && json::parse(*sanitized.value) == json({{"nested", json::array({{{"ansiOutput", "keep"}}})}}),
            "Only configured presentation fields may be removed");

        // Tool-owned content passes through the existing history DSL verbatim.
        // Session neither inspects the tool name nor materializes image bytes.
        std::ifstream history_config_file(
            std::filesystem::path(HH_TOOL_RULES_DIR).parent_path() / "history" / "openai.json");
        require(static_cast<bool>(history_config_file), "Cannot load Responses history configuration");
        const json history_rules = json::parse(history_config_file);
        const json responses_protocol = {
            {"history_rules", history_rules},
            {"request", {{"endpoint", "responses"}, {"input", "input"},
                {"context", "instructions"}, {"tools", "responses"}}}
        };
        const std::string image_base64 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/qXcAAAAASUVORK5CYII=";
        const json image_parts = json::array({
            {{"type", "input_text"}, {"text", "image metadata"}},
            {{"type", "input_image"}, {"image_url", "data:image/png;base64," + image_base64}}
        });
        const json tool_message = {
            {"role", "tool"}, {"tool_call_id", "call_image"}, {"content", image_parts}
        };
        const json image_history = json::array({tool_message});
        const auto request = sessions_v2::detail::build_protocol_request(
            responses_protocol, "vision-fixture", image_history, json::array(), "", json::object());
        require(request.at("input").at(0).at("type") == "function_call_output"
            && request.at("input").at(0).at("call_id") == "call_image"
            && request.at("input").at(0).at("output") == image_parts,
            "Existing DSL must route tool-owned content without transformation");
        require(image_history == json::array({tool_message}),
            "Session request assembly must not mutate tool history");
        const auto compacted = sessions_v2::detail::build_transcript(image_history);
        require(!compacted && compacted.error
            && compacted.error->type == "unsupported_model",
            "Text-only compaction must reject binary image contents");

        std::cout << "Session tool-result projection tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
