#include <model_protocol>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

#ifndef HH_HISTORY_JSON_DIR
#define HH_HISTORY_JSON_DIR "lib/model_protocol/src/history"
#endif

#ifndef HH_HISTORY_PROOF_JSON_DIR
#define HH_HISTORY_PROOF_JSON_DIR "formal_verification/rules/history"
#endif

namespace
{
using Json = nlohmann::json;
using model_protocol::Result;
namespace history = model_protocol::history;

void require(bool condition, const std::string& message)
{
    if (!condition)
        throw std::runtime_error(message);
}

Json read(const std::filesystem::path& path)
{
    std::ifstream input(path);
    if (!input)
        throw std::runtime_error("Missing test configuration: " + path.string());
    return Json::parse(input);
}

void good(const Result<Json>& actual, const Json& expected, std::string_view context)
{
    if (!actual)
        throw std::runtime_error(std::string(context) + ": " + actual.error->message);
    require(*actual.value == expected,
            std::string(context) + " unexpected conversion:\n" + actual.value->dump(2));
}

void bad(const Result<Json>& actual, std::string_view type, std::string_view context)
{
    require(!actual && actual.error.has_value() && actual.error->source == "model_protocol" &&
                actual.error->type == type && !actual.error->message.empty() && !actual.error->data.empty(),
            std::string(context) + ": expected structured " + std::string(type));
}

Json sample_history()
{
    return Json::array(
        {{{"role", "user"}, {"content", "hello"}},
         {{"role", "assistant"},
          {"content", "working"},
          {"reasoning_content", "chain"},
          {"tool_calls",
           Json::array({{{"id", "a"},
                         {"type", "function"},
                         {"function", {{"name", "shell"}, {"arguments", R"({"cmd":"pwd"})"}}}},
                        {{"id", "b"},
                         {"type", "function"},
                         {"function", {{"name", "read_file"}, {"arguments", R"({"path":"README.md"})"}}}}})}},
         {{"role", "tool"}, {"tool_call_id", "a"}, {"content", "ok"}},
         {{"role", "tool"}, {"tool_call_id", "b"}, {"content", "done"}}});
}
} // namespace

int main()
{
    try
    {
        const std::filesystem::path production(HH_HISTORY_JSON_DIR);
        const std::filesystem::path verified(HH_HISTORY_PROOF_JSON_DIR);
        const Json openai = read(production / "openai.json");
        const Json nanoGPT = read(production / "nanoGPT.json");
        const Json deepseek = read(production / "deepseek.json");
        const Json antigravity = read(production / "antigravity.json");
        require(openai == read(verified / "openai.json") && nanoGPT == read(verified / "nanoGPT.json") &&
                    deepseek == read(verified / "deepseek.json"),
                "C++ rules must match the JSON values tested by Lean");

        const Json history_input = sample_history();
        const Json original = history_input;
        const Json expected_chat = Json::array(
            {history_input[0],
             {{"role", "assistant"}, {"content", "working"}, {"tool_calls", history_input[1]["tool_calls"]}},
             history_input[2],
             history_input[3]});
        const Json expected_responses =
            Json::array({history_input[0],
                         {{"role", "assistant"}, {"content", "working"}},
                         {{"type", "function_call"},
                          {"call_id", "a"},
                          {"name", "shell"},
                          {"arguments", R"({"cmd":"pwd"})"}},
                         {{"type", "function_call"},
                          {"call_id", "b"},
                          {"name", "read_file"},
                          {"arguments", R"({"path":"README.md"})"}},
                         {{"type", "function_call_output"}, {"call_id", "a"}, {"output", "ok"}},
                         {{"type", "function_call_output"}, {"call_id", "b"}, {"output", "done"}}});

        good(history::convert(openai, "chat_completions", history_input), expected_chat, "OpenAI chat");
        good(history::convert_file(production / "openai.json", "responses", history_input),
             expected_responses, "OpenAI Responses");
        good(history::convert(nanoGPT, "chat_completions", history_input), expected_chat, "NanoGPT chat");
        good(history::convert_file(production / "nanoGPT.json", "responses", history_input),
             expected_responses, "NanoGPT Responses");
        good(history::convert(deepseek, "chat_completions", history_input), history_input,
             "DeepSeek reasoning");
        good(history::convert_file(production / "deepseek.json", "responses", history_input),
             expected_responses, "DeepSeek Responses");
        good(history::convert_file(production / "antigravity.json", "responses", history_input),
             expected_responses, "Antigravity Responses tool history");
        good(history::convert(
                 deepseek, "responses",
                 Json::array({{{"role", "assistant"}, {"tool_calls", history_input[1]["tool_calls"]}}})),
             Json::array({expected_responses[2], expected_responses[3]}),
             "DeepSeek Responses tool-only assistant");
        require(original == history_input, "Conversion must never mutate DB history");

        const std::string data_url = "data:image/png;base64,AQIDBA==";
        const Json multimodal_content =
            Json::array({{{"type", "input_text"}, {"text", "Look at this image"}},
                         {{"type", "input_image"}, {"image_url", data_url}},
                         {{"type", "input_text"}, {"text", "And describe its color"}}});
        const Json multimodal_history = Json::array({{{"role", "user"}, {"content", multimodal_content}}});
        good(history::convert(antigravity, "responses", multimodal_history), multimodal_history,
             "Antigravity passes through inline image content");
        const Json antigravity_native =
            Json::array({{{"role", "assistant"},
                          {"response_item", {{"type", "function_call"},
                                             {"call_id", "ag_call"},
                                             {"name", "shell"},
                                             {"arguments", "{}"},
                                             {"thought_signature", "opaque_signature"}}}},
                         {{"role", "tool"}, {"tool_call_id", "ag_call"}, {"content", "ok"}}});
        good(history::convert(antigravity, "responses", antigravity_native),
             Json::array({antigravity_native[0]["response_item"],
                          {{"type", "function_call_output"}, {"call_id", "ag_call"}, {"output", "ok"}}}),
             "Antigravity preserves upstream thought signatures on tool replay");
        const Json antigravity_image_reply =
            Json::array({{{"role", "assistant"}, {"content", multimodal_content}}});
        good(history::convert(antigravity, "responses", antigravity_image_reply),
             antigravity_image_reply, "Antigravity assistant image replay stays within gateway-supported parts");
        bad(history::convert(antigravity, "responses",
                             Json::array({{{"role", "tool"}, {"content", "orphan"}}})),
            "validation_error", "Antigravity rejects tool results without call IDs");
        const Json multimodal_chat = Json::array(
            {{{"role", "user"},
              {"content", Json::array({{{"type", "text"}, {"text", "Look at this image"}},
                                       {{"type", "image_url"}, {"image_url", {{"url", data_url}}}},
                                       {{"type", "text"}, {"text", "And describe its color"}}})}}});
        for (const Json* vendor : {&openai, &deepseek, &nanoGPT})
        {
            good(history::convert(*vendor, "chat_completions", multimodal_history), multimodal_chat,
                 "Chat Completions maps every multimodal part");
            good(history::convert(*vendor, "responses", multimodal_history), multimodal_history,
                 "Responses retains canonical multimodal parts");
            good(history::convert(*vendor, "chat_completions",
                                  Json::array({{{"role", "user"}, {"content", "normal text"}}})),
                 Json::array({{{"role", "user"}, {"content", "normal text"}}}),
                 "Legacy string user content remains unchanged");
            good(history::convert(*vendor, "chat_completions",
                                  Json::array({{{"role", "user"}, {"content", Json::array()}}})),
                 Json::array({{{"role", "user"}, {"content", Json::array()}}}),
                 "Empty content array remains empty");
            const Json existing_parts = Json::array(
                {{{"type", "text"}, {"text", "Ready"}},
                 {{"type", "image_url"}, {"image_url", {{"url", data_url}, {"detail", "high"}}}}});
            good(history::convert(*vendor, "chat_completions",
                                  Json::array({{{"role", "user"}, {"content", existing_parts}}})),
                 Json::array({{{"role", "user"}, {"content", existing_parts}}}),
                 "Existing chat parts are passed through without losing options");
            bad(history::convert(
                    *vendor, "chat_completions",
                    Json::array({{{"role", "user"}, {"content", Json::array({{{"type", "input_image"}}})}}})),
                "validation_error", "Image missing required URL");
            const Json other_part = Json::array({{{"type", "unexpected_content"}, {"payload", "data"}}});
            good(history::convert(*vendor, "chat_completions",
                                  Json::array({{{"role", "user"}, {"content", other_part}}})),
                 Json::array({{{"role", "user"}, {"content", other_part}}}),
                 "Other history part types pass through unchanged");
        }
        require(multimodal_history[0]["content"] == multimodal_content,
                "Multimodal mapping must not mutate canonical content");

        // A generated assistant image is NOT an assistant input_image content
        // part in Responses. The declarative rule emits an image_generation_call
        // output item while preserving native output/reasoning replay unchanged.
        const Json generated_assistant =
            Json::array({{{"role", "assistant"},
                          {"phase", "final_answer"},
                          {"content", Json::array({{{"type", "input_text"}, {"text", "A diagram"}},
                                                   {{"type", "input_image"}, {"image_url", data_url}},
                                                   {{"type", "output_text"}, {"text", "Ready"}}})}}});
        const Json expected_generated =
            Json::array({{{"role", "assistant"},
                          {"phase", "final_answer"},
                          {"content", Json::array({{{"type", "output_text"}, {"text", "A diagram"}}})}},
                         {{"type", "image_generation_call"},
                          {"id", "ig_local_a2f79f10b8beed4c"},
                          {"status", "completed"},
                          {"result", "AQIDBA=="}},
                         {{"role", "assistant"},
                          {"phase", "final_answer"},
                          {"content", Json::array({{{"type", "output_text"}, {"text", "Ready"}}})}}});
        good(history::convert(openai, "responses", generated_assistant), expected_generated,
             "Responses DSL replays generated assistant images as image output items");
        good(history::convert(
                 openai, "responses",
                 Json::array({{{"role", "assistant"},
                               {"content", Json::array({{{"type", "input_image"},
                                                         {"image_url", "hhasset:fixture.png"}}})}}})),
             Json::array({{{"type", "image_generation_call"},
                           {"id", "ig_local_fc1a4b576b585aa9"},
                           {"status", "completed"},
                           {"result", "hhasset:fixture.png"}}}),
             "Unmaterialized asset references remain identifiable before Session materialization");
        bad(history::convert(
                openai, "responses",
                Json::array(
                    {{{"role", "assistant"},
                      {"content", Json::array({{{"type", "input_image"},
                                                {"image_url", "https://invalid.example/image.png"}}})}}})),
            "validation_error", "Unmaterialized non-asset image must fail locally");

        // Missing optional content must be omitted, not converted to null.
        Json only_calls =
            Json::array({{{"role", "assistant"}, {"tool_calls", history_input[1]["tool_calls"]}}});
        good(history::convert(openai, "chat_completions", only_calls), only_calls, "Tool-only Chat message");
        good(history::convert(openai, "responses", only_calls),
             Json::array({expected_responses[2], expected_responses[3]}),
             "Responses expands a tool-only message");
        good(history::convert(openai, "responses", Json::array({{{"role", "assistant"}}})), Json::array(),
             "Responses omits missing optional fields");

        // The Lean-proven native passthrough keeps every item unchanged:
        // phase, opaque reasoning and call IDs are not reconstructed as text.
        const Json native = Json::array(
            {{{"type", "reasoning"},
              {"id", "rs_1"},
              {"encrypted_content", "ciphertext"},
              {"summary", Json::array()}},
             {{"type", "message"},
              {"phase", "commentary"},
              {"role", "assistant"},
              {"content", Json::array({{{"type", "output_text"}, {"text", "working"}}})}},
             {{"type", "function_call"}, {"call_id", "call_a"}, {"name", "read"}, {"arguments", "{}"}}});
        Json nativeHistory = Json::array();
        for (const auto& item : native)
            nativeHistory.push_back({{"role", "assistant"}, {"response_item", item}});
        good(history::convert(openai, "responses", nativeHistory), native,
             "OpenAI Responses preserves arbitrary native output in order");
        good(history::convert(deepseek, "responses", nativeHistory), Json::array(),
             "DeepSeek Responses omits unsupported native-only reasoning");
        good(history::convert(nanoGPT, "responses", nativeHistory), Json::array(),
             "NanoGPT Responses omits unsupported native-only reasoning");
        good(history::convert(deepseek, "chat_completions",
                              Json::array({{{"role", "assistant"}, {"response_item", native[0]}}})),
             Json::array(), "DeepSeek Chat optional reasoning absence");
        good(history::convert(
                 openai, "responses",
                 Json::array({{{"role", "assistant"}, {"content", "working"}, {"phase", "commentary"}}})),
             Json::array({{{"role", "assistant"}, {"content", "working"}, {"phase", "commentary"}}}),
             "Phase retained for generic commentary snapshots");

        // A PRESENT null value is not a missing optional value.
        good(history::convert(openai, "chat_completions",
                              Json::array({{{"role", "assistant"}, {"content", nullptr}}})),
             Json::array({{{"role", "assistant"}, {"content", nullptr}}}), "Explicit JSON null preserved");

        bad(history::convert(openai, "unknown", history_input), "validation_error", "Unknown endpoint");
        bad(history::convert(openai, "responses", Json::object()), "validation_error",
            "History must be an array");
        bad(history::convert(openai, "responses", Json::array({{{"content", "x"}}})), "validation_error",
            "Missing role");
        bad(history::convert(openai, "responses",
                             Json::array({{{"role", "system"}, {"content", "context"}}})),
            "validation_error", "No rule for system role");
        bad(history::convert(openai, "responses", Json::array({{{"role", "tool"}, {"content", "orphan"}}})),
            "validation_error", "Missing required call_id");
        bad(history::convert(openai, "responses",
                             Json::array({{{"role", "assistant"}, {"tool_calls", nullptr}}})),
            "validation_error", "each must select array");
        bad(history::convert_file(production / "does_not_exist.json", "responses", history_input), "io_error",
            "Missing configuration file");

        Json malformed = openai;
        malformed["responses"]["rules"]["assistant"][1]["emit"]["object"]["call_id"] =
            Json{{"not_supported", Json::array({"id"})}};
        bad(history::convert(malformed, "responses", history_input), "validation_error",
            "Unknown DSL operator");
        malformed = openai;
        malformed["responses"]["rules"]["user"][0]["when_present"] = "content";
        bad(history::convert(malformed, "responses", history_input), "validation_error",
            "Malformed selector");
        malformed = openai;
        malformed["responses"]["rules"]["user"][0]["each"] = Json::array({"content"});
        malformed["responses"]["rules"]["user"][0]["when_present"] = Json::array({"content"});
        bad(history::convert(malformed, "responses", history_input), "validation_error", "Ambiguous action");
        malformed = openai;
        malformed["chat_completions"]["rules"]["user"][0]["emit"]["object"]["content"]["map_if_array"]
                 ["cases"][0]["when"]["path"] = "type";
        bad(history::convert(malformed, "chat_completions", multimodal_history), "validation_error",
            "Malformed multimodal mapping predicate");
        malformed = openai;
        malformed["chat_completions"]["rules"]["user"][0]["emit"]["object"]["content"]["map_if_array"]
                 ["cases"] = Json::array();
        bad(history::convert(malformed, "chat_completions", multimodal_history), "validation_error",
            "Empty multimodal mapping cases");

        // Rules can refer to arbitrary nested objects/array indexes without
        // introducing a provider branch into the interpreter.
        const Json custom = {
            {"wire",
             {{"rules",
               {{"event",
                 Json::array({{{"emit",
                                {{"object",
                                  {{"kind", {{"const", "custom"}}},
                                   {"value", {{"path", Json::array({"payload", 1, "text"})}}},
                                   {"missing", {{"optional_path", Json::array({"absent"})}}}}}}}}})}}}}}};
        good(history::convert(
                 custom, "wire",
                 Json::array({{{"role", "event"}, {"payload", Json::array({0, {{"text", "selected"}}})}}})),
             Json::array({{{"kind", "custom"}, {"value", "selected"}}}), "Arbitrary rule paths");

        std::cout << "Model protocol JSON-driven history conversion tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
