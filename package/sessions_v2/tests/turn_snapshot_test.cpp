#include "event_port_fixture.h"
#include <event_port>
#include <error/error.shared_leaf.h>
#include <session_request.contract.h>

#include <iostream>
#include <chrono>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using nlohmann::json;

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}

void send(sessions_v2::EventSink sink, std::string raw)
{
    require(sink.on_event != nullptr, "Missing provider event callback");
    auto result = sink.on_event(sink.context, std::move(raw));
    if (result.error)
        throw std::runtime_error("Provider event callback failed: " + result.error->message);
}

void finish(sessions_v2::EventSink sink)
{
    require(sink.on_finished != nullptr, "Missing provider finished callback");
    auto result = sink.on_finished(sink.context);
    require(!result.error, "Provider finished callback failed");
}

const event_port::Event& event_at(const std::vector<event_port::EventPtr>& events, std::size_t index,
                                  const char* type)
{
    require(index < events.size(), "Missing provider event");
    require(events[index] != nullptr, "Provider event is null");
    require(events[index]->type == type, "Unexpected provider event type");
    return *events[index];
}
} // namespace

namespace sessions_v2
{
CompactionResult fixture_request(const std::string&, sessions_v2::TransportProvider, const std::string& endpoint,
                         const std::string& model_id, std::string_view, std::string_view,
                         const nlohmann::json&, const nlohmann::json&, bool compact, const nlohmann::json&,
                         sessions_v2::EventSink response_sink, sessions_v2::EventSink summary_sink,
                         CompactionResponse*, const std::function<void(const nlohmann::json&)>&,
                         const nlohmann::json&, const nlohmann::json&, const std::filesystem::path&, bool,
                         std::string_view, bool, detail::RequestDispatch*)
{
    if (model_id == "http-401")
        throw std::runtime_error("HTTP request failed with status 401 (invalid_api_key)");
    if (model_id == "metadata-only")
    {
        send(response_sink, R"({"type":"response.created","response":{"id":"req_metadata"}})");
        send(response_sink, R"({"type":"response.completed","response":{"status":"completed","output":[]}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (model_id == "metadata-then-token")
    {
        send(response_sink, R"({"type":"response.created","response":{"id":"req_token"}})");
        send(response_sink, R"({"type":"response.in_progress"})");
        send(response_sink, R"({"type":"response.output_text.delta","delta":""})");
        send(response_sink, R"({"type":"response.output_text.delta","delta":"hello"})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (model_id == "tool-only-gate")
    {
        send(response_sink, R"({"type":"response.created","response":{"id":"req_tool"}})");
        send(
            response_sink,
            R"({"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_accepted","name":"read","arguments":"{}"}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (model_id == "error-before-output")
    {
        send(response_sink, R"({"type":"response.created","response":{"id":"req_failed"}})");
        send(response_sink, R"({"type":"response.failed","error":{"message":"invalid key"}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (model_id == "image-fixture")
    {
        send(
            response_sink,
            R"({"type":"response.output_item.added","item":{"id":"img_1","type":"image_generation_call","status":"in_progress"}})");
        send(response_sink,
             R"({"type":"response.image_generation_call.generating","item_id":"img_1","output_index":0})");
        send(
            response_sink,
            R"({"type":"response.output_item.done","item":{"id":"img_1","type":"image_generation_call","result":"YWJj","status":"completed"}})");
        send(
            response_sink,
            R"({"type":"response.completed","response":{"status":"completed","output":[{"id":"img_1","type":"image_generation_call","result":"YWJj","status":"completed"}]}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (model_id == "codex-empty-output")
    {
        send(
            response_sink,
            R"({"type":"response.output_item.done","output_index":0,"item":{"id":"rs_real","type":"reasoning","summary":[],"encrypted_content":"opaque-real"}})");
        send(
            response_sink,
            R"({"type":"response.output_item.done","output_index":1,"item":{"id":"msg_real","type":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Checking files"}]}})");
        send(
            response_sink,
            R"({"type":"response.output_item.done","output_index":2,"item":{"id":"fc_real","type":"function_call","call_id":"call_real","name":"read","arguments":"{}"}})");
        send(response_sink, R"({"type":"response.completed","response":{"status":"completed","output":[]}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (model_id == "codex-partial-completion")
    {
        send(
            response_sink,
            R"({"type":"response.output_item.done","output_index":0,"item":{"id":"rs_partial","type":"reasoning","summary":[],"encrypted_content":"encrypted-only-in-done"}})");
        send(
            response_sink,
            R"({"type":"response.completed","response":{"status":"completed","output":[{"id":"rs_partial","type":"reasoning","summary":[]},{"id":"msg_final","type":"message","role":"assistant","phase":"final","content":[{"type":"output_text","text":"Completed"}]}]}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (model_id == "codex-unindexed-reorder")
    {
        send(
            response_sink,
            R"({"type":"response.output_item.done","item":{"type":"function_call","call_id":"unindexed","name":"read","arguments":"{}","opaque":"keep-me"}})");
        send(
            response_sink,
            R"({"type":"response.completed","response":{"status":"completed","output":[{"id":"rs_early","type":"reasoning","encrypted_content":"native-reasoning","summary":[]},{"id":"fc_late","type":"function_call","call_id":"unindexed","name":"read","arguments":"{}"}]}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (endpoint.find("/responses") != std::string::npos)
    {
        send(response_sink, R"({"type":"response.reasoning_summary_text.delta","delta":"thinking"})");
        send(response_sink, R"({"type":"response.output_text.delta","delta":"answer"})");
        send(
            response_sink,
            R"({"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_2","name":"read","arguments":"{}"}})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
    if (!compact)
    {
        send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"before "}}]})");
        send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"tools"}}]})");
        send(
            response_sink,
            R"({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\"filePath\":\""}}]}}]})");
        send(
            response_sink,
            R"({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"a.ts\"}"}}]}}]})");
        finish(response_sink);
        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }

    send(summary_sink, R"({"choices":[{"index":0,"delta":{"content":"sum "}}]})");
    send(summary_sink, R"({"choices":[{"index":0,"delta":{"content":"mary"}}]})");
    // Summary time must include real provider work even when events are
    // buffered until the following request proves model output.
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    finish(summary_sink);

    send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"think "}}]})");
    send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"more"}}]})");
    send(response_sink, R"({"choices":[{"index":0,"delta":{"content":"reply "}}]})");
    send(response_sink, R"({"choices":[{"index":0,"delta":{"content":"done"}}]})");
    finish(response_sink);

    return CompactionResult{json::array(), json{{"state", "unavailable"}}};
}
} // namespace sessions_v2

namespace
{
// Exercise the production turn's exact event/compaction state machine while
// explicitly supplying deterministic provider events. Unlike a duplicate
// global Request stub, this does not shadow the production Public operation.
sessions_v2::detail::TurnResult fixture_turn(
    const std::string& credential_signature, const std::string& endpoint,
    const std::string& model_id, sessions_v2::TransportProvider provider,
    std::string_view compaction_prompt, std::string_view context_prompt,
    const nlohmann::json& session_current, const nlohmann::json& tool_definitions,
    bool compact, const nlohmann::json& history,
    const std::function<void(const nlohmann::json&)>& on_tools = {},
    const std::function<void(const nlohmann::json&)>& on_messages = {},
    std::stop_token stop = {},
    const nlohmann::json& request_options = nlohmann::json::object(),
    const nlohmann::json& request_protocol = nlohmann::json::object(),
    const std::filesystem::path& workspace_path = {}, bool image_enabled = false,
    const std::function<void()>& on_provider_response = {}, std::string_view loop_id = {},
    bool transcript = true, sessions_v2::detail::RequestDispatch* dispatch = nullptr)
{
    return sessions_v2::detail::run_turn(test_event_port(),
        credential_signature, endpoint, model_id, provider,
        compaction_prompt, context_prompt, session_current, tool_definitions,
        compact, history, on_tools, on_messages, stop, request_options,
        request_protocol, workspace_path, image_enabled, on_provider_response,
        loop_id, transcript, dispatch, &sessions_v2::fixture_request);
}
} // namespace

int main()
{
    try
    {
        auto registration = sessions_v2::detail::checked_port(test_event_port(), event_port::Register{"provider", {}});
        auto summary_registration =
            sessions_v2::detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
        std::vector<event_port::EventPtr> summary_events;
        std::exception_ptr summary_reader_failure;
        std::jthread summary_reader(
            [&]
            {
                try
                {
                    for (;;)
                    {
                        auto next = event_port::port(event_port::Read{summary_registration});
                        if (next.error)
                        {
                            if (next.error->type == "registration_closed")
                                return;
                            throw std::runtime_error(next.error->message);
                        }
                        auto native = std::move(*next.value);
                        if (native &&
                            (native->type == "summary_started" || native->type == "summary_finished" ||
                             native->type == "summary_failed"))
                            summary_events.push_back(std::move(native));
                    }
                }
                catch (...)
                {
                    summary_reader_failure = std::current_exception();
                }
            });
        struct SummaryCleanup
        {
            decltype(summary_registration)& id;
            std::jthread& reader;
            ~SummaryCleanup()
            {
                if (!reader.joinable())
                    return;
                (void)event_port::port(event_port::Close{id});
                reader.join();
            }
        } summary_cleanup{summary_registration, summary_reader};
        std::vector<event_port::EventPtr> events;
        std::exception_ptr reader_failure;
        std::jthread reader(
            [&]
            {
                try
                {
                    for (;;)
                    {
                        auto next = event_port::port(event_port::Read{registration});
                        if (next.error)
                        {
                            if (next.error->type == "registration_closed")
                                return;
                            throw sessions_v2::ErrorException(
                                sessions_v2::detail::convert_error<sessions_v2::Error>(
                                    std::move(*next.error)));
                        }
                        events.push_back(std::move(*next.value));
                    }
                }
                catch (...)
                {
                    reader_failure = std::current_exception();
                }
            });
        // Release a blocked EventPort reader even if an assertion fails before
        // the explicit close at the end of the fixture.
        struct ReaderCleanup
        {
            decltype(registration)& registration_id;
            std::jthread& worker;
            ~ReaderCleanup()
            {
                if (!worker.joinable())
                    return;
                (void)event_port::port(event_port::Close{registration_id});
                worker.join();
            }
        } reader_cleanup{registration, reader};

        (void)fixture_turn("fixture", "https://api.openai.com/v1/chat/completions",
                                            "fixture", sessions_v2::TransportProvider::openai, "summary", "",
                                            json{{"messages", json::array()}}, json::array(), true,
                                            json::array({json{{"role", "user"}, {"content", "fixture"}}}));

        // The summary lifecycle must be visible while its provider transcript
        // remains held until the later request's model-output proof.
        sessions_v2::detail::checked_port(test_event_port(), event_port::Close{summary_registration});
        summary_reader.join();
        if (summary_reader_failure)
            std::rethrow_exception(summary_reader_failure);
        require(summary_events.size() == 2, "Expected one start and one finish for native Summary");
        const auto& summary_start = event_at(summary_events, 0, "summary_started");
        const auto& summary_finish = event_at(summary_events, 1, "summary_finished");
        require(summary_start.data.at("phase") == "summary" &&
                    summary_start.data.at("started_at_ms").get<std::int64_t>() > 0,
                "Native Summary did not publish a real-time start");
        require(summary_finish.data.at("phase") == "summary" &&
                    summary_finish.data.at("duration_ms").get<std::int64_t>() >= 15,
                "Native Summary did not publish a terminal lifecycle before model proof");

        (void)fixture_turn("fixture", "https://api.openai.com/v1/chat/completions",
                                            "fixture", sessions_v2::TransportProvider::openai, "summary", "",
                                            json::object(), json::array(), false, json::array());

        const json responses_protocol = {
            {"request",
             {{"stream_content", {{"type", "response.output_text.delta"}, {"path", json::array({"delta"})}}},
              {"stream_reasoning",
               {{"type", "response.reasoning_summary_text.delta"}, {"path", json::array({"delta"})}}}}}};
        const auto responses_turn = fixture_turn(
            "fixture", "https://api.openai.com/v1/responses", "fixture",
            sessions_v2::TransportProvider::openai, "summary", "", json::object(), json::array(), false,
            json::array(), {}, {}, {}, json::object(), responses_protocol);
        require(responses_turn.response_output.size() == 1 &&
                    responses_turn.response_output.at(0).value("call_id", "") == "call_2",
                "Responses output_item.done without output_index lost native tool call");

        const json image_protocol = {
            {"request", json::object()},
            {"output_image_rules",
             {{"activity_cases",
               json::array(
                   {json{{"event",
                          {{"path", json::array({"type"})}, {"equals", "response.output_item.added"}}},
                         {"item_when",
                          {{"path", json::array({"item", "type"})}, {"equals", "image_generation_call"}}},
                         {"identity", json::array({"item", "id"})},
                         {"status", "running"}},
                    json{{"event",
                          {{"path", json::array({"type"})},
                           {"equals", "response.image_generation_call.generating"}}},
                         {"identity", json::array({"item_id"})},
                         {"status", "generating"}}})},
              {"cases",
               json::array(
                   {json{
                        {"event", {{"path", json::array({"type"})}, {"equals", "response.output_item.done"}}},
                        {"items", {{"path", json::array({"item"})}, {"array", false}}},
                        {"item_when", {{"path", json::array({"type"})}, {"equals", "image_generation_call"}}},
                        {"payload", json::array({"result"})},
                        {"identity", json::array({"id"})},
                        {"encoding", "base64"}},
                    json{
                        {"event", {{"path", json::array({"type"})}, {"equals", "response.completed"}}},
                        {"items", {{"path", json::array({"response", "output"})}, {"array", true}}},
                        {"item_when", {{"path", json::array({"type"})}, {"equals", "image_generation_call"}}},
                        {"payload", json::array({"result"})},
                        {"identity", json::array({"id"})},
                        {"encoding", "base64"}}})}}}};
        const auto image_turn = fixture_turn(
            "fixture", "https://api.openai.com/v1/responses", "image-fixture",
            sessions_v2::TransportProvider::openai, "summary", "", json::object(), json::array(), false,
            json::array(), {}, {}, {}, json::object(), image_protocol);
        require(image_turn.response_output.size() == 1 &&
                    image_turn.response_output[0].value("type", "") == "image_generation_call",
                "Native response replay must keep image_generation_call unchanged");

        const auto empty_turn = fixture_turn(
            "fixture", "https://api.openai.com/v1/responses", "codex-empty-output",
            sessions_v2::TransportProvider::openai, "summary", "", json::object(), json::array(), false,
            json::array(), {}, {}, {}, json::object(), responses_protocol);
        require(empty_turn.response_output.size() == 3 &&
                    empty_turn.response_output[0].at("encrypted_content") == "opaque-real" &&
                    empty_turn.response_output[1].at("phase") == "commentary" &&
                    empty_turn.response_output[2].at("call_id") == "call_real",
                "Empty response.completed.output erased earlier native Codex output items");

        const auto partial_turn = fixture_turn(
            "fixture", "https://api.openai.com/v1/responses", "codex-partial-completion",
            sessions_v2::TransportProvider::openai, "summary", "", json::object(), json::array(), false,
            json::array(), {}, {}, {}, json::object(), responses_protocol);
        require(partial_turn.response_output.size() == 2 &&
                    partial_turn.response_output[0].at("encrypted_content") == "encrypted-only-in-done" &&
                    partial_turn.response_output[1].at("phase") == "final",
                "Terminal response output discarded completed native fields or item order");

        const auto reordered_turn = fixture_turn(
            "fixture", "https://api.openai.com/v1/responses", "codex-unindexed-reorder",
            sessions_v2::TransportProvider::openai, "summary", "", json::object(), json::array(), false,
            json::array(), {}, {}, {}, json::object(), responses_protocol);
        require(reordered_turn.response_output.size() == 2 &&
                    reordered_turn.response_output[0].at("encrypted_content") == "native-reasoning" &&
                    reordered_turn.response_output[1].at("call_id") == "unindexed" &&
                    reordered_turn.response_output[1].at("opaque") == "keep-me" &&
                    reordered_turn.response_output[1].at("id") == "fc_late",
                "Unindexed output_item.done was matched to the wrong completed item");

        int response_proofs = 0;
        const auto proof = [&]
        {
            ++response_proofs;
            sessions_v2::detail::checked_port(test_event_port(), event_port::Emit{
                "provider", event_port::Level::info, "native_proof_test", {}, json::object()});
        };
        const auto gated = [&](const std::string& name)
        {
            return fixture_turn("fixture", "https://api.openai.com/v1/responses", name,
                                                 sessions_v2::TransportProvider::openai, "summary", "",
                                                 json::object(), json::array(), false, json::array(), {}, {},
                                                 {}, json::object(), responses_protocol, {}, false, proof);
        };
        (void)gated("metadata-only");
        (void)gated("error-before-output");
        require(response_proofs == 0, "Metadata-only or failed provider stream must not confirm the model");
        bool rejected = false;
        try
        {
            (void)gated("http-401");
        }
        catch (const std::runtime_error& failure)
        {
            rejected = std::string(failure.what()).find("401") != std::string::npos;
        }
        require(rejected && response_proofs == 0,
                "HTTP 401 without a model token/tool must fail without native success proof");
        (void)gated("metadata-then-token");
        require(response_proofs == 1, "Nonempty model token must confirm exactly once");
        (void)gated("tool-only-gate");
        require(response_proofs == 2, "Tool-only model call must confirm exactly once");

        auto closed = event_port::port(event_port::Close{registration});
        reader.join();
        require(!closed.error, "Provider registration could not be closed");
        if (reader_failure)
            std::rethrow_exception(reader_failure);

        require(events.size() == 55, "Unexpected provider event count");

        const auto& summary_started = event_at(events, 0, "started");
        require(summary_started.data.at("started_at_ms").get<std::int64_t>() > 0,
                "Deferred summary started event must preserve its actual start time");
        event_at(events, 1, "data");
        event_at(events, 2, "data");
        const auto& summary = event_at(events, 3, "summary_snapshot");
        require(summary.data.at("phase") == "summary", "Summary snapshot phase is wrong");
        require(summary.data.at("response") == "summary", "Summary snapshot response is wrong");
        require(summary.data.at("content") == "sum mary", "Summary snapshot is incomplete");
        require(summary.data.at("duration_ms").get<std::int64_t>() >= 15,
                "Deferred summary duration must include provider work before native proof");
        require(event_at(events, 4, "finished").data.at("duration_ms") == summary.data.at("duration_ms"),
                "Summary finished event lost native duration");

        event_at(events, 5, "data");
        event_at(events, 6, "data");
        const auto& reasoning = event_at(events, 7, "reasoning_snapshot");
        require(reasoning.data.at("response") == "reasoning", "Reasoning snapshot response is wrong");
        require(reasoning.data.at("reasoning") == "think more", "Reasoning snapshot is incomplete");

        // The reasoning snapshot must be published before the first reply delta.
        const auto& first_reply = event_at(events, 8, "data");
        require(first_reply.data.at("response") == "content",
                "Chat Completions content activity was not resolved");
        require(first_reply.data.at("raw").get<std::string>().find("reply ") != std::string::npos,
                "Reasoning snapshot was not emitted before reply");
        event_at(events, 9, "data");

        const auto& content = event_at(events, 10, "content_snapshot");
        require(content.data.at("response") == "content", "Content snapshot response is wrong");
        require(content.data.at("content") == "reply done", "Content snapshot is incomplete");
        event_at(events, 11, "finished");

        // Tool-only deltas must close reasoning *before* the tool parser sees
        // them. Previously reasoning_snapshot was delayed until stream finish.
        event_at(events, 12, "data");
        event_at(events, 13, "data");
        const auto& before_tools = event_at(events, 14, "reasoning_snapshot");
        require(before_tools.data.at("reasoning") == "before tools",
                "Reasoning must be complete when the first tool delta arrives");
        const auto& first_tool_delta = event_at(events, 15, "data");
        require(first_tool_delta.data.at("response") == "tool",
                "Chat Completions tool activity was not resolved via tool DSL");
        require(first_tool_delta.data.at("raw").get<std::string>().find("tool_calls") != std::string::npos,
                "Reasoning snapshot was not emitted before first tool delta");
        event_at(events, 16, "data");
        event_at(events, 17, "finished");

        require(event_at(events, 5, "data").data.at("response") == "reasoning",
                "Chat Completions reasoning activity was not resolved");
        require(event_at(events, 18, "data").data.at("response") == "reasoning",
                "Responses reasoning activity was not resolved from protocol selectors");
        event_at(events, 19, "reasoning_snapshot");
        require(event_at(events, 20, "data").data.at("response") == "content",
                "Responses content activity was not resolved from protocol selectors");
        event_at(events, 21, "content_snapshot");
        require(event_at(events, 22, "data").data.at("response") == "tool",
                "Responses tool activity was not resolved via tool DSL");
        event_at(events, 23, "finished");

        event_at(events, 24, "data");
        const auto& image_started = event_at(events, 25, "image_generation_activity");
        require(image_started.data.at("id") == "img_1" && image_started.data.at("status") == "running",
                "Image start did not precede completed output");
        event_at(events, 26, "data");
        const auto& image_generating = event_at(events, 27, "image_generation_activity");
        require(image_generating.data.at("id") == "img_1" &&
                    image_generating.data.at("status") == "generating",
                "Image generating event lost native identity");
        event_at(events, 28, "data");
        const auto& generated = event_at(events, 29, "output_images");
        require(generated.data.at("images").at(0).at("data") == "YWJj" &&
                    generated.data.at("images").at(0).at("id") == "img_1",
                "Native image output DSL did not publish a canonical image event");
        event_at(events, 30, "data");
        const auto& replayed = event_at(events, 31, "output_images");
        require(replayed.data.at("images").at(0).at("id") == "img_1",
                "Completed response fallback lost image output");
        event_at(events, 32, "finished");
        for (std::size_t index = 33; index < 37; ++index)
            event_at(events, index, "data");
        const auto& durable_empty = event_at(events, 36, "data").data;
        require(json::parse(durable_empty.at("raw").get<std::string>()).at("response").at("output").empty(),
                "The provider raw completed event was changed");
        require(durable_empty.at("native_output").size() == 3 &&
                    durable_empty.at("native_output")[0].at("encrypted_content") == "opaque-real" &&
                    durable_empty.at("native_output")[1].at("phase") == "commentary" &&
                    durable_empty.at("native_output")[2].at("call_id") == "call_real",
                "Durable completion did not retain native output_item.done items");
        event_at(events, 37, "finished");
        for (std::size_t index = 38; index < 40; ++index)
            event_at(events, index, "data");
        const auto& durable_partial = event_at(events, 39, "data").data;
        require(durable_partial.at("native_output").size() == 2 &&
                    durable_partial.at("native_output")[0].at("encrypted_content") ==
                        "encrypted-only-in-done",
                "Durable partial output lost opaque native reasoning");
        event_at(events, 40, "finished");
        event_at(events, 41, "data");
        event_at(events, 42, "data");
        const auto& durable_reordered = event_at(events, 42, "data").data;
        require(durable_reordered.at("native_output")[0].at("encrypted_content") == "native-reasoning" &&
                    durable_reordered.at("native_output")[1].at("opaque") == "keep-me",
                "Durable completion did not retain native merged output order");
        event_at(events, 43, "finished");

        // The callback's synthetic marker stands in for native Session V2's
        // model_response_started. No raw provider event may precede this proof.
        event_at(events, 44, "native_proof_test");
        for (std::size_t index = 45; index < 49; ++index)
            event_at(events, index, "data");
        require(json::parse(event_at(events, 45, "data").data.at("raw").get<std::string>()).at("type") ==
                    "response.created",
                "Buffered metadata must flush only after native proof");
        require(event_at(events, 48, "data").data.at("raw").get<std::string>().find("hello") !=
                    std::string::npos,
                "Buffered provider events must preserve order through first token");
        event_at(events, 49, "content_snapshot");
        event_at(events, 50, "finished");
        event_at(events, 51, "native_proof_test");
        event_at(events, 52, "data");
        event_at(events, 53, "data");
        event_at(events, 54, "finished");

        std::cout << "sessions_v2 response snapshot tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
