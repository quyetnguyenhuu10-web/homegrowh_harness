#include <model_protocol>
#include <session_v2>
#include <util/build_protocol_request.h>
#include <request/request.compaction.support_public.h>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    using nlohmann::json;
    void require(bool condition, const char* reason)
    {
        if (!condition) throw std::runtime_error(reason);
    }
    json call(const char* id)
    {
        return {{"id", id}, {"type", "function"},
            {"function", {{"name", "LoadTool"}, {"arguments", R"({"group":"standard"})"}}}};
    }
}

int main()
{
    try
    {
        std::ifstream rules_file(std::filesystem::path(HH_TOOL_RULES_DIR).parent_path()
            / "history" / "openai.json");
        require(bool(rules_file), "Cannot load real OpenAI history rules");
        const json protocol = {
            {"request", {{"endpoint", "responses"}, {"input", "input"},
                {"context", "instructions"}, {"tools", "responses"}}},
            {"history_rules", json::parse(rules_file)},
            {"usage_rules", json::object()}
        };
        const auto invoke = [&protocol](const json& history)
        {
            return sessions_v2::detail::build_protocol_request(
                protocol, &model_protocol::history::convert, "fixture", history, json::array(), "", json::object());
        };

        const json partial = json::array({
            {{"role", "user"}, {"content", "fixture"}},
            {{"role", "assistant"}, {"tool_calls", json::array({call("load-a"), call("load-b")})}},
            {{"role", "tool"}, {"tool_call_id", "load-a"}, {"content", "loaded"}}
        });
        bool rejected = false;
        try { (void)invoke(partial); }
        catch (const sessions_v2::ErrorException& error)
        {
            const auto& native = error.error();
            require(native.source == "sessions_v2"
                && native.operation == "validate_tool_history"
                && native.type == "validation_error"
                && native.data.at(0).at("unpaired_tool_calls").at(0).at("tool_call_id") == "load-b",
                "Incomplete multi-call history lost the missing call ID");
            rejected = true;
        }
        require(rejected, "Incomplete stored history was sent to the provider");

        auto complete = partial;
        complete.push_back({{"role", "tool"}, {"tool_call_id", "load-b"}, {"content", "loaded"}});
        const auto request = invoke(complete);
        require(request.at("input").size() == 5
            && request.at("input")[1].at("call_id") == "load-a"
            && request.at("input")[2].at("call_id") == "load-b",
            "Healthy multi-call history was not preserved by model DSL");
        // Summary content mentioning a call is only text, never a tool call.
        const auto summary = invoke(json::array({{{"role", "user"},
            {"content", "Summary mentioned function_call load-a"}}}));
        require(summary.at("input").size() == 1,
            "Compacted plain-text summary was mistaken for a pending function call");

        const auto failed = sessions_v2::detail::request_with_key(
            sessions_v2::TransportProvider::openai,
            {},
            "not-a-valid-provider-url", "fixture", "fixture-key", "",
            json{{"messages", json::array({{{"role", "user"}, {"content", "hello"}}})}},
            json::array(), json::array(), {}, false, {}, nullptr, {}, "", json::object(),
            protocol);
        require(!failed && failed.error && failed.error->operation == "request"
            && failed.error->type == "dependency_error"
            && failed.error->data.at(0).at("phase") == "response_request"
            && !failed.error->causes.empty(),
            "Ordinary response failure was mislabeled as compaction or lost cause");

        std::cout << "Session missing-output preflight and ordinary request error label PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
