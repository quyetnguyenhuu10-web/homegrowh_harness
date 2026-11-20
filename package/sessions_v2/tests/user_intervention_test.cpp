#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include "command.h"

#include <nlohmann/json.hpp>
#include <atomic>
#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using json = nlohmann::json;
std::mutex mutex;
std::condition_variable cv;
bool first_started = false;
bool release_first = false;
std::atomic<int> requests{0};
json observed_second;
std::vector<std::string> applied_input_ids;
std::vector<std::string> accepted_input_ids;
std::vector<std::string> native_event_order;
std::vector<std::string> observed_loop_ids;
std::vector<std::string> request_event_loops;
std::vector<std::uint64_t> request_event_turns;
std::vector<json> request_payloads;
std::vector<std::string> payload_event_order;
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
void reject(auto&& operation, const char* expected_type)
{
    bool rejected = false;
    try
    {
        operation();
    }
    catch (const sessions_v2::ErrorException& cause)
    {
        rejected = cause.error().source == "sessions_v2" &&
                   cause.error().operation == "enqueue_user_message" && cause.error().type == expected_type;
    }
    require(rejected, "Invalid user intervention was accepted or reported wrong error");
}
} // namespace

namespace sessions_v2
{
CompactionResult fixture_compact_history(const std::string&, TransportProvider, const std::string&,
                                 const std::string&, std::string_view, const json&, EventSink, const json&,
                                 const json&, std::string_view)
{
    throw std::runtime_error("Unexpected compaction");
}

CompactionResult fixture_request(const std::string&, TransportProvider, const std::string&, const std::string&,
                         std::string_view, std::string_view, const json& current, const json&, bool,
                         const json& history, EventSink sink, EventSink, CompactionResponse*,
                         const std::function<void(const json&)>& on_messages, const json&, const json&,
                         const std::filesystem::path&, bool, std::string_view loop_id, bool,
                         detail::RequestDispatch*)
{
    require(loop_id.starts_with("loop_") && loop_id.size() == 37, "Native request has no loop_id");
    observed_loop_ids.emplace_back(loop_id);
    const int request_index = requests.fetch_add(1);
    json assembled = history;
    for (const auto& message : current.at("messages"))
        assembled.push_back(message);
    if (on_messages)
        on_messages(assembled);
    if (request_index == 0)
    {
        std::unique_lock lock(mutex);
        first_started = true;
        cv.notify_all();
        cv.wait(lock, [] { return release_first; });
    }
    else
        observed_second = assembled;
    auto emitted = sink.on_event(
        sink.context,
        json{{"choices",
              json::array({{{"index", 0},
                            {"delta", {{"content", request_index == 0 ? "first reply" : "second reply"}}}}})}}
            .dump());
    require(!emitted.error, "Provider fixture could not emit content");
    auto finished = sink.on_finished(sink.context);
    require(!finished.error, "Provider fixture could not finish stream");
    return {std::move(assembled), {{"context", 70}}};
}
} // namespace sessions_v2

int main()
{
    using namespace sessions_v2;
    auto events = detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
    std::exception_ptr event_error;
    std::jthread reader(
        [&]
        {
            try
            {
                for (;;)
                {
                    auto event = event_port::port(event_port::Read{events});
                    if (event.error)
                    {
                        if (event.error->type == "registration_closed")
                            return;
                        throw std::runtime_error(event.error->message);
                    }
                    if ((*event.value)->type == "request_payload")
                    {
                        std::lock_guard lock(mutex);
                        request_payloads.push_back((*event.value)->data);
                        payload_event_order.push_back(
                            "payload:" +
                            std::to_string((*event.value)->data.at("turn_id").get<std::uint64_t>()));
                    }
                    if ((*event.value)->type == "request_start")
                    {
                        std::lock_guard lock(mutex);
                        request_event_loops.push_back((*event.value)->data.at("loop_id").get<std::string>());
                        request_event_turns.push_back(
                            (*event.value)->data.at("turn_id").get<std::uint64_t>());
                        payload_event_order.push_back("start:" + std::to_string(request_event_turns.back()));
                    }
                    if ((*event.value)->type == "user_message_applied")
                    {
                        std::lock_guard lock(mutex);
                        applied_input_ids.push_back((*event.value)->data.at("input_id").get<std::string>());
                        cv.notify_all();
                    }
                    if ((*event.value)->type == "user_message_request_accepted")
                    {
                        std::lock_guard lock(mutex);
                        accepted_input_ids.push_back((*event.value)->data.at("input_id").get<std::string>());
                        native_event_order.push_back("accepted:" + accepted_input_ids.back());
                        cv.notify_all();
                    }
                }
            }
            catch (...)
            {
                event_error = std::current_exception();
            }
        });
    try
    {
        const auto wire = json::array({19, 18, {{"input_id", "u-1"}, {"content", "Message A"}}});
        require(sessions_v2_runtime::decode_command(json::to_cbor(wire)).opcode ==
                    sessions_v2_runtime::CommandOpcode::enqueue_user_message,
                "Intervention opcode 18 is not exposed to native runtime");
        for (auto field : {"input_id", "content"})
        {
            auto malformed = wire;
            malformed[2].erase(field);
            bool failed = false;
            try
            {
                (void)sessions_v2_runtime::decode_command(json::to_cbor(malformed));
            }
            catch (const std::invalid_argument&)
            {
                failed = true;
            }
            require(failed, "Malformed native intervention escaped decoder validation");
        }
        SessionConfig config;
        config.credential_signature = "offline";
        config.model_id = "offline";
        config.endpoint = "https://api.openai.com/v1/chat/completions";
        config.workspace_path = std::filesystem::temp_directory_path();
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        config.context_limit = 128000;
        config.compact_threshold = 100000;
        config.request_runner = &sessions_v2::fixture_request;
        config.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "Original"}}})}};
        config.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()},
            {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};
        auto session = register_session(std::move(config));
        auto stage = declare_request(session);
        const auto first_id = start_request(session, std::move(stage));
        {
            std::unique_lock lock(mutex);
            require(cv.wait_for(lock, std::chrono::seconds(5), [] { return first_started; }),
                    "Provider fixture never entered the active Request");
        }
        const auto first = enqueue_user_message(session, "u-1", "Message A");
        const auto second = enqueue_user_message(session, "u-2", "Message B");
        const auto duplicate = enqueue_user_message(session, "u-1", "Message A");
        require(first.at("status") == "queued" && first.at("queue_depth") == 1 &&
                    second.at("status") == "queued" && second.at("queue_depth") == 2 &&
                    duplicate.at("status") == "duplicate" && duplicate.at("queue_depth") == 2,
                "Native Session FIFO did not acknowledge distinct, ordered inputs");
        reject([&] { (void)enqueue_user_message(session, "u-1", "CHANGED"); }, "validation_error");
        reject([&] { (void)enqueue_user_message(session, "", "text"); }, "validation_error");
        require(!session.cancel_requested(), "Intervention must not invoke Cancel");
        {
            std::lock_guard lock(mutex);
            release_first = true;
        }
        cv.notify_all();
        require(wait_request(session).model_finished, "First model Request did not finish");
        complete_request(session, first_id);
        require(session.state() == SessionState::request && !session.finished(),
                "Final assistant reply must continue when FIFO contains user intervention");
        {
            std::unique_lock lock(mutex);
            require(cv.wait_for(lock, std::chrono::seconds(3), [] { return applied_input_ids.size() == 2; }),
                    "Native Session did not publish correlated user_message_applied events");
            require(applied_input_ids == std::vector<std::string>{"u-1", "u-2"},
                    "Native application events changed input_id FIFO ordering");
        }
        auto next = declare_request(session);
        const auto next_id = start_request(session, std::move(next));
        require(wait_request(session).model_finished, "Continuation request did not finish");
        {
            std::unique_lock lock(mutex);
            require(cv.wait_for(lock, std::chrono::seconds(3), [] { return accepted_input_ids.size() == 2; }),
                    "Native provider did not confirm intervened user message in Request N+1");
            require(accepted_input_ids == std::vector<std::string>{"u-1", "u-2"},
                    "Native provider confirmation reordered or duplicated inputs");
            const auto first_accepted =
                std::find(native_event_order.begin(), native_event_order.end(), "accepted:u-1");
            const auto second_accepted =
                std::find(native_event_order.begin(), native_event_order.end(), "accepted:u-2");
            require(first_accepted < second_accepted, "Native request proof did not preserve FIFO");
            require(native_event_order.size() == 2,
                    "Session must not report a request inclusion proof more than once per input");
        }
        require(observed_second == json::array({{{"role", "user"}, {"content", "Original"}},
                                                {{"role", "assistant"}, {"content", "first reply"}},
                                                {{"role", "user"}, {"content", "Message A"}},
                                                {{"role", "user"}, {"content", "Message B"}}}),
                "Request N+1 lost assistant reply or FIFO order");
        complete_request(session, next_id);
        require(session.finished() && requests == 2, "Empty FIFO must preserve normal Session EOF");
        reject([&] { (void)enqueue_user_message(session, "u-3", "Too late"); }, "state_error");
        (void)close_session(std::move(session));
        detail::checked_port(test_event_port(), event_port::Close{events});
        reader.join();
        require(request_payloads.size() >= 2, "Missing per-Request payload diagnostics");
        require(request_payloads[0].at("body").at("messages").empty(), "Session config input was resent");
        require(request_payloads[1].at("body").at("messages").size() == 2,
                "Intervention payload must contain only the two new user messages");
        require(request_payloads[1].dump().find("Original") == std::string::npos,
                "Payload diagnostic repeated the initial current/history");
        require(payload_event_order.size() >= 4 && payload_event_order[0] == "payload:1" &&
                    payload_event_order[1] == "start:1" && payload_event_order[2] == "payload:2" &&
                    payload_event_order[3] == "start:2",
                "Payload diagnostic was not emitted before model Request");
        if (event_error)
            std::rethrow_exception(event_error);
        require(observed_loop_ids.size() == 2 && observed_loop_ids[0] == observed_loop_ids[1],
                "Steering must retain the native processing loop across Requests");
        require(request_event_loops == observed_loop_ids && request_event_turns.size() == 2 &&
                    request_event_turns[0] != request_event_turns[1],
                "Native event loop_id must match transport while turn_id remains Request-scoped");
        std::cout << "USER_INTERVENTION_PASS: native opcode 18, non-cancelling FIFO, reply preservation, "
                     "single Session\n";
        return 0;
    }
    catch (const std::exception& cause)
    {
        {
            std::lock_guard lock(mutex);
            release_first = true;
        }
        cv.notify_all();
        detail::checked_port(test_event_port(), event_port::Close{events});
        reader.join();
        std::cerr << cause.what() << '\n';
        return 1;
    }
}
