#include <session_v2>
#include <request/request.h>
#include <util/build_protocol_request.h>
#include <event_port>
#include <error/event_port.h>

#include <atomic>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <set>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
    using nlohmann::json;
    std::atomic<unsigned> summary_count{0};
    std::atomic<unsigned> request_count{0};
    std::mutex observed_mutex;
    std::vector<json> summaries;
    std::vector<json> currents;

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    json load(const char* filename)
    {
        std::ifstream file(filename);
        require(bool(file), "Could not read tool definition fixture");
        return json::parse(file);
    }

    // Provider may reject ANY function call without its corresponding output,
    // including calls that appear while Session is doing mid-tool compaction.
    void check_pairs(const json& history)
    {
        require(history.is_array(), "History must be an array");
        std::multiset<std::string> calls;
        std::multiset<std::string> results;
        for (const auto& message : history)
        {
            if (!message.is_object()) continue;
            if (message.value("role", "") == "assistant" && message.contains("tool_calls"))
            {
                for (const auto& call : message.at("tool_calls"))
                    calls.insert(call.at("id").get<std::string>());
            }
            if (message.value("role", "") == "tool")
                results.insert(message.at("tool_call_id").get<std::string>());
        }
        require(calls == results, "Provider received a tool call without its output");
    }

    void emit(sessions_v2::EventSink sink, const json& payload)
    {
        auto result = sink.on_event(sink.context, payload.dump());
        require(!result.error, "Mock provider stream failed");
    }
}

namespace sessions_v2
{
    CompactionResult compact_history(const std::string&, TransportProvider,
        const std::string&, const std::string&, std::string_view,
        const json& history, EventSink, const json&, const json&)
    {
        // With the old pre-result check, the very first call to this mock
        // contains an assistant function_call but no tool result: FAIL.
        check_pairs(history);
        ++summary_count;
        {
            std::lock_guard lock(observed_mutex);
            summaries.push_back(history);
        }
        return {json::array({{{"role", "user"}, {"content", "compacted summary"}}}),
            {{"context", 10}}};
    }

    CompactionResult request(const std::string&, TransportProvider,
        const std::string&, const std::string&, std::string_view, std::string_view,
        const json& current, const json&, bool,
        const json& history, EventSink sink, EventSink, CompactionResponse*,
        const std::function<void(const json&)>& on_messages,
        const json&, const json&, const std::filesystem::path&, bool)
    {
        const auto index = request_count.fetch_add(1);
        json assembled = history;
        for (const auto& message : current.at("messages")) assembled.push_back(message);
        check_pairs(assembled);
        if (on_messages) on_messages(assembled);
        {
            std::lock_guard lock(observed_mutex);
            currents.push_back(assembled);
        }
        if (index == 0)
        {
            // The same provider request announces two manager calls.
            // Session must process both in order; each can independently
            // hit the compaction threshold.
            emit(sink, {{"choices", json::array({{{"index", 0}, {"delta", {{"tool_calls", json::array({
                {{"index", 0}, {"id", "load-id"}, {"type", "function"},
                    {"function", {{"name", "LoadTool"}, {"arguments", R"({"group":"standard"})"}}}},
                {{"index", 1}, {"id", "unload-id"}, {"type", "function"},
                    {"function", {{"name", "UnloadTool"}, {"arguments", R"({"group":"standard"})"}}}}
            })}}}}})}});
        }
        else emit(sink, {{"choices", json::array({{{"index", 0}, {"delta", {{"content", "done"}}}}})}});
        auto finished = sink.on_finished(sink.context);
        require(!finished.error, "Provider stream could not finish");
        return {std::move(assembled), {{"context", 50}}};
    }
}

int main()
{
    using namespace sessions_v2;
    auto registration = detail::checked_port(event_port::Register{"sessions_v2", {}});
    std::exception_ptr event_error;
    std::jthread reader([&]
    {
        try
        {
            for (;;)
            {
                auto event = event_port::port(event_port::Read{registration});
                if (event.error)
                {
                    if (event.error->type == "registration_closed") break;
                    throw std::runtime_error(event.error->message);
                }
            }
        }
        catch (...) { event_error = std::current_exception(); }
    });
    try
    {

        SessionConfig config;
        config.credential_signature = "offline";
        config.model_id = "offline";
        config.endpoint = "https://api.openai.com/v1/chat/completions";
        config.workspace_path = std::filesystem::temp_directory_path();
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        config.context_limit = 128000;
        config.compact_threshold = 1; // Always cross it when appending a tool.
        config.history = json::array();
        config.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "trigger"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        config.tool_groups = {{"standard", load(HH_STANDARD_TOOL_SCHEMA)}};
        config.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()}, {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}
        };

        auto session = register_session(std::move(config));
        auto stage = declare_request(session);
        const auto turn = start_request(session, std::move(stage));
        for (std::uint64_t index = 0; index < 2; ++index)
        {
            auto status = wait_request(session);
            require(status.next_tool && status.next_tool->at("tool_index") == index,
                "Manager call index is wrong");
            approve_tool(session, turn, index);
        }
        require(wait_request(session).model_finished, "Initial model stream did not complete");
        complete_request(session, turn);
        auto continuation = declare_request(session);
        const auto final_turn = start_request(session, std::move(continuation));
        require(wait_request(session).model_finished, "Continuation failed");
        complete_request(session, final_turn);
        require(session.finished(), "Session did not terminate");
        (void)close_session(std::move(session));

        detail::checked_port(event_port::Close{registration});
        reader.join();
        if (event_error) std::rethrow_exception(event_error);
        require(summary_count == 2 && summaries.size() == 2 && request_count == 2,
            "Each finished LoadTool/UnloadTool pair should compact once");
        check_pairs(summaries[0]);
        check_pairs(summaries[1]);
        require(summaries[0].back().at("tool_call_id") == "load-id"
            && summaries[1].back().at("tool_call_id") == "unload-id",
            "Mid-tool compaction did not include the just-completed tool result");

        std::cout << "LoadTool/UnloadTool compaction pairs PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        detail::checked_port(event_port::Close{registration});
        reader.join();
        std::cerr << error.what() << '\n';
        return 1;
    }
}
