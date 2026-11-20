#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <util/build_protocol_request.h>
#include <event_port>
#include <error/error.shared_leaf.h>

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
std::atomic<bool> text_only_tool_case{false};
std::mutex observed_mutex;
std::vector<json> summaries;
std::vector<json> currents;
std::vector<json> emitted_events;

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}

json load(const char* filename)
{
    std::ifstream file(filename);
    require(bool(file), "Could not read tool definition fixture");
    return json::parse(file);
}

// Provider may reject ANY function call without its corresponding output.
void check_pairs(const json& history)
{
    require(history.is_array(), "History must be an array");
    std::multiset<std::string> calls;
    std::multiset<std::string> results;
    for (const auto& message : history)
    {
        if (!message.is_object())
            continue;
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
} // namespace

namespace sessions_v2
{
CompactionResult fixture_compact_history(const std::string&, TransportProvider, const std::string&,
                                 const std::string&, std::string_view, const json& history, EventSink,
                                 const json&, const json&, std::string_view)
{
    // With the old pre-result check, the very first call to this mock
    // contains an assistant function_call but no tool result: FAIL.
    check_pairs(history);
    ++summary_count;
    {
        std::lock_guard lock(observed_mutex);
        summaries.push_back(history);
    }
    return {json::array({{{"role", "user"}, {"content", "compacted summary"}}}), {{"context", 10}}};
}

CompactionResult fixture_request(const std::string&, TransportProvider, const std::string&, const std::string&,
                         std::string_view, std::string_view, const json& current, const json&, bool compact,
                         const json& history, EventSink sink, EventSink, CompactionResponse*,
                         const std::function<void(const json&)>& on_messages, const json&, const json&,
                         const std::filesystem::path&, bool, std::string_view, bool, detail::RequestDispatch*)
{
    const auto index = request_count.fetch_add(1);
    // Match the production request loop: compact PREVIOUS history only,
    // then append current tool calls/results without summarizing them.
    json assembled = history;
    if (compact && !history.empty())
        assembled = fixture_compact_history("", TransportProvider::openai, "", "", "", history, EventSink{},
                                    json::object(), json::object(), std::string_view{})
                        .messages;
    for (const auto& message : current.at("messages"))
        assembled.push_back(message);
    check_pairs(assembled);
    if (on_messages)
        on_messages(assembled);
    {
        std::lock_guard lock(observed_mutex);
        currents.push_back(assembled);
    }
    if (text_only_tool_case.load())
    {
        if (index == 0)
        {
            emit(sink, {{"choices",
                         json::array({{{"index", 0}, {"delta", {{"content", "visible commentary"}}}}})}});
            emit(
                sink,
                {{"choices",
                  json::array({{{"index", 0},
                                {"delta",
                                 {{"tool_calls",
                                   json::array({{{"index", 0},
                                                 {"id", "fallback-id"},
                                                 {"type", "function"},
                                                 {"function",
                                                  {{"name", "LoadTool"},
                                                   {"arguments", R"({"group":"computer_use"})"}}}}})}}}}})}});
            emit(sink, {{"type", "response.completed"},
                        {"response", {{"status", "completed"}, {"output", json::array()}}}});
        }
        else
            emit(sink, {{"choices", json::array({{{"index", 0}, {"delta", {{"content", "done"}}}}})}});
        auto finished = sink.on_finished(sink.context);
        require(!finished.error, "Text fallback mock stream could not finish");
        return {std::move(assembled), {{"context", 50}}};
    }
    if (index == 0)
    {
        // The same provider request announces two manager calls.
        // Session must process both in order and compact only after both
        // results are available.
        emit(sink,
             {{"choices",
               json::array(
                   {{{"index", 0},
                     {"delta",
                      {{"tool_calls",
                        json::array({{{"index", 0},
                                      {"id", "load-id"},
                                      {"type", "function"},
                                      {"function",
                                       {{"name", "LoadTool"}, {"arguments", R"({"group":"computer_use"})"}}}},
                                     {{"index", 1},
                                      {"id", "load-repeat-id"},
                                      {"type", "function"},
                                      {"function",
                                       {{"name", "LoadTool"},
                                        {"arguments", R"({"group":"computer_use"})"}}}}})}}}}})}});
        // Exact Codex regression: all native items were delivered through
        // output_item.done, but response.completed.output is empty.
        emit(sink, {{"type", "response.output_item.done"},
                    {"output_index", 0},
                    {"item",
                     {{"type", "reasoning"},
                      {"id", "rs-test"},
                      {"encrypted_content", "opaque-test"},
                      {"summary", json::array()}}}});
        emit(sink, {{"type", "response.output_item.done"},
                    {"output_index", 1},
                    {"item",
                     {{"type", "message"},
                      {"id", "msg-test"},
                      {"role", "assistant"},
                      {"phase", "commentary"},
                      {"content", json::array({{{"type", "output_text"}, {"text", "working"}}})}}}});
        emit(sink, {{"type", "response.output_item.done"},
                    {"output_index", 2},
                    {"item",
                     {{"type", "function_call"},
                      {"id", "fc-first"},
                      {"call_id", "load-id"},
                      {"name", "LoadTool"},
                      {"arguments", R"({"group":"computer_use"})"}}}});
        emit(sink, {{"type", "response.output_item.done"},
                    {"output_index", 3},
                    {"item",
                     {{"type", "function_call"},
                      {"id", "fc-second"},
                      {"call_id", "load-repeat-id"},
                      {"name", "LoadTool"},
                      {"arguments", R"({"group":"computer_use"})"}}}});
        emit(sink, {{"type", "response.completed"},
                    {"response", {{"status", "completed"}, {"output", json::array()}}}});
    }
    else
        emit(sink, {{"choices", json::array({{{"index", 0}, {"delta", {{"content", "done"}}}}})}});
    auto finished = sink.on_finished(sink.context);
    require(!finished.error, "Provider stream could not finish");
    return {std::move(assembled), {{"context", 50}}};
}
} // namespace sessions_v2


// The native Session owns one deterministic provider port per instance.
// Tests never replace globally linked production Request implementations.
static sessions_v2::SessionConfig withFixtureRequest(sessions_v2::SessionConfig value)
{
    value.request_runner = &sessions_v2::fixture_request;
    return value;
}

int main()
{
    using namespace sessions_v2;
    // Observe both native Session events and provider summary stream to prove
    // the actual delivery ordering across the compaction boundary.
    auto registration = detail::checked_port(test_event_port(), event_port::Register{"", {}});
    std::exception_ptr event_error;
    std::jthread reader(
        [&]
        {
            try
            {
                for (;;)
                {
                    auto event = event_port::port(event_port::Read{registration});
                    if (event.error)
                    {
                        if (event.error->type == "registration_closed")
                            break;
                        throw std::runtime_error(event.error->message);
                    }
                    const auto& item = **event.value;
                    json refs = json::object();
                    for (const auto& ref : item.references)
                        refs[ref.type] = ref.value;
                    emitted_events.push_back({{"source", item.package},
                                              {"type", item.type},
                                              {"data", item.data},
                                              {"refs", std::move(refs)}});
                }
            }
            catch (...)
            {
                event_error = std::current_exception();
            }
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
        config.tool_groups = {{"standard", load(HH_STANDARD_TOOL_SCHEMA)},
                              {"computer_use", load(HH_COMPUTER_TOOL_SCHEMA)}};
        config.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()},
            {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};

        auto session = register_session(withFixtureRequest(std::move(config)));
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

        // A provider may stream text and tools without any native message item.
        // The next tool continuation must receive the complete visible text.
        text_only_tool_case.store(true);
        request_count.store(0);
        const auto prior_requests = currents.size();
        SessionConfig fallback;
        fallback.credential_signature = "offline";
        fallback.model_id = "offline";
        fallback.endpoint = "https://api.openai.com/v1/chat/completions";
        fallback.workspace_path = std::filesystem::temp_directory_path();
        fallback.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        fallback.context_limit = 128000;
        fallback.compact_threshold = 128000;
        fallback.history = json::array();
        fallback.session_current = {
            {"messages", json::array({{{"role", "user"}, {"content", "test visible commentary"}}})}};
        fallback.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        fallback.tool_groups = {{"standard", load(HH_STANDARD_TOOL_SCHEMA)},
                                {"computer_use", load(HH_COMPUTER_TOOL_SCHEMA)}};
        fallback.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()},
            {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};
        auto fallback_session = register_session(withFixtureRequest(std::move(fallback)));
        auto fallback_stage = declare_request(fallback_session);
        const auto fallback_turn = start_request(fallback_session, std::move(fallback_stage));
        require(wait_request(fallback_session).next_tool.has_value(),
                "Text fallback model did not emit its tool call");
        approve_tool(fallback_session, fallback_turn, 0);
        require(wait_request(fallback_session).model_finished, "Text fallback stream did not finish");
        complete_request(fallback_session, fallback_turn);
        auto resume_stage = declare_request(fallback_session);
        const auto resume_turn = start_request(fallback_session, std::move(resume_stage));
        require(wait_request(fallback_session).model_finished, "Text fallback continuation failed");
        complete_request(fallback_session, resume_turn);
        require(fallback_session.finished(), "Text fallback Session did not terminate");
        (void)close_session(std::move(fallback_session));

        require(currents.size() == prior_requests + 2, "Missing fallback continuation Request");
        const auto& fallback_history = currents[prior_requests + 1];
        check_pairs(fallback_history);
        bool found_text = false;
        bool found_call = false;
        for (const auto& row : fallback_history)
        {
            if (!row.is_object() || row.value("role", "") != "assistant")
                continue;
            if (row.value("content", "") == "visible commentary")
            {
                require(!found_call, "Visible commentary was appended after the tool call");
                found_text = true;
            }
            if (row.contains("tool_calls"))
                found_call = true;
        }
        if (!found_text || !found_call)
            throw std::runtime_error("Tool continuation dropped Session content: " + fallback_history.dump());

        detail::checked_port(test_event_port(), event_port::Close{registration});
        reader.join();
        if (event_error)
            std::rethrow_exception(event_error);
        std::size_t summary_finished_at = emitted_events.size();
        std::size_t special_current_at = emitted_events.size();
        std::size_t following_provider_at = emitted_events.size();
        std::string compaction_stream;
        std::string compaction_loop;
        unsigned special_count = 0;
        for (std::size_t i = 0; i < emitted_events.size(); ++i)
        {
            const auto& event = emitted_events[i];
            if (event.at("source") == "provider" && event.at("type") == "finished" &&
                event.at("data").value("phase", "") == "summary")
            {
                summary_finished_at = i;
                compaction_stream = event.at("refs").value("stream_id", "");
                compaction_loop = event.at("refs").value("loop_id", "");
            }
            if (event.at("source") == "sessions_v2" && event.at("type") == "compaction_session_current")
            {
                ++special_count;
                special_current_at = i;
                const auto& payload = event.at("data");
                require(payload.value("special", false) && payload.value("version", 0) == 1 &&
                            payload.value("phase", "") == "compaction",
                        "Compaction current snapshot is missing its special marker");
                require(!compaction_stream.empty() && !compaction_loop.empty() &&
                            event.at("refs").value("stream_id", "") == compaction_stream &&
                            event.at("refs").value("loop_id", "") == compaction_loop &&
                            payload.value("loop_id", "") == compaction_loop,
                        "Compaction current snapshot lost its provider stream/loop correlation");
                require(payload.contains("messages") && payload.at("messages").is_array() &&
                            payload.at("messages") == json(currents[1].begin() + 1, currents[1].end()),
                        "Compaction current snapshot differs from exact Request suffix");
            }
            if (special_current_at < i && following_provider_at == emitted_events.size() &&
                event.at("source") == "provider" && event.at("type") == "data" &&
                event.at("data").value("phase", "") == "request")
                following_provider_at = i;
        }
        require(special_count == 1 && summary_finished_at < special_current_at &&
                    special_current_at < following_provider_at,
                "Compaction event lifecycle must be summary_finished -> special session_current -> provider "
                "output");
        require(summary_count == 1 && summaries.size() == 1 && request_count == 2,
                "Compaction must happen once before the continuation Request");
        check_pairs(summaries[0]);
        require(summaries[0].size() == 1 && summaries[0][0].value("content", "") == "trigger",
                "Compaction consumed session_current instead of prior request history");
        std::set<std::string> current_results;
        bool found_reasoning = false;
        bool found_phase = false;
        require(currents.size() == 4, "Both provider continuation Requests must be issued");
        check_pairs(currents[1]);
        require(currents[1][0].value("content", "") == "compacted summary",
                "Continuation lost the prior history summary");
        for (const auto& row : currents[1])
        {
            if (row.is_object() && row.value("role", "") == "tool" && row.contains("tool_call_id") &&
                row.at("tool_call_id").is_string())
                current_results.insert(row.at("tool_call_id").get<std::string>());
            if (row.is_object() && row.contains("response_item") && row.at("response_item").is_object())
            {
                found_reasoning |= row.at("response_item").value("encrypted_content", "") == "opaque-test";
                found_phase |= row.at("response_item").value("phase", "") == "commentary";
            }
        }
        require(found_reasoning && found_phase &&
                    current_results == std::set<std::string>{"load-id", "load-repeat-id"},
                "Continuation lost native reasoning, commentary phase or a current tool call/result pair");

        std::cout << "Complete Request tool compaction PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        detail::checked_port(test_event_port(), event_port::Close{registration});
        reader.join();
        std::cerr << error.what() << '\n';
        return 1;
    }
}
