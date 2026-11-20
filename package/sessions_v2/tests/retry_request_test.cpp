#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <nlohmann/json.hpp>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using json = nlohmann::json;
std::atomic<int> calls{0};
std::atomic<int> scenario{0}; // 0: recoverable, 1: failure after first token, 2: exhausted
std::mutex lock;
std::vector<json> events;
std::vector<json> inputs;
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
sessions_v2::SessionConfig config()
{
    sessions_v2::SessionConfig result;
    result.credential_signature = "offline";
    result.model_id = "offline";
    result.endpoint = "https://api.openai.com/v1/chat/completions";
    result.workspace_path = std::filesystem::temp_directory_path();
    result.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
    result.context_limit = 128000;
    result.compact_threshold = 100000;
    result.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "Exact input"}}})}};
    result.request_protocol = {
        {"request", {{"endpoint", "chat_completions"}}},
        {"history_rules", json::object()},
        {"usage_rules", json::object()},
        {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};
    return result;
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
                         const std::filesystem::path&, bool, std::string_view, bool, detail::RequestDispatch*)
{
    const int attempt = calls.fetch_add(1);
    json assembled = history;
    for (const auto& message : current.at("messages"))
        assembled.push_back(message);
    {
        std::lock_guard guard(lock);
        inputs.push_back(assembled);
    }
    if (on_messages)
        on_messages(assembled);
    if ((attempt == 0 && scenario.load() == 0) || scenario.load() == 2)
        throw ErrorException(
            Error{"provider", "request", "connection_error", "Temporary upstream connection failed", {}, {}});
    auto emitted =
        sink.on_event(sink.context, R"({"choices":[{"index":0,"delta":{"content":"Recovered answer"}}]})");
    require(!emitted.error, "Failed to emit provider response");
    if (attempt == 0 && scenario.load() == 1)
        throw ErrorException(
            Error{"provider", "request", "connection_error", "Upstream disconnected after token", {}, {}});
    auto finished = sink.on_finished(sink.context);
    require(!finished.error, "Failed to finish provider response");
    return {std::move(assembled), {{"context", 70}}};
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
    using namespace std::chrono_literals;
    auto registration = detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
    std::exception_ptr reader_error;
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
                    std::lock_guard guard(lock);
                    events.push_back({{"type", (*event.value)->type}, {"data", (*event.value)->data}});
                }
            }
            catch (...)
            {
                reader_error = std::current_exception();
            }
        });
    int result = 0;
    std::string stage = "register";
    try
    {
        auto session = register_session(withFixtureRequest(config()));
        stage = "start original";
        auto requestStage = declare_request(session);
        const auto original_id = start_request(session, std::move(requestStage));
        require(original_id == 1, "Native Request token identity was altered");
        bool available = false;
        stage = "waiting for eligible error";
        for (int i = 0; i < 1000 && !available; ++i)
        {
            try
            {
                (void)request_status(session);
            }
            catch (const ErrorException& failure)
            {
                available = failure.error().type == "request_retry_available" &&
                            failure.error().causes.size() == 1 &&
                            failure.error().causes[0].message == "Temporary upstream connection failed";
                if (!available)
                {
                    std::cerr << "Unexpected error type: " << failure.error().type
                              << " causes=" << failure.error().causes.size() << "\n";
                    if (!failure.error().causes.empty())
                        std::cerr << "First cause: " << failure.error().causes[0].message << "\n";
                    throw;
                }
            }
            if (!available)
                std::this_thread::sleep_for(5ms);
        }
        require(available, "Pre-response Request failure did not offer retry with original cause");
        require(!session.cancel_requested() && session.state() == SessionState::streaming,
                "Eligible Request failure cancelled or closed native Session");
        stage = "reject stale";
        bool rejected = false;
        try
        {
            (void)retry_request(session, original_id + 1, original_id, 1, 2);
        }
        catch (const ErrorException& failure)
        {
            rejected = failure.error().type == "state_error";
        }
        require(rejected, "Retry did not reject a stale Request ID");
        stage = "execute retry";
        const auto new_id = retry_request(session, original_id, original_id, 1, 2);
        require(new_id == original_id + 1, "Retry did not allocate the next normal turn ID");
        stage = "wait for recovery";
        auto completed = wait_request(session);
        require(completed.model_finished && completed.turn_id == new_id,
                "Retry did not finish its new Request");
        stage = "complete recovered";
        complete_request(session, new_id);
        require(session.finished() && calls == 2, "Retry was not the final successful native Request");
        (void)close_session(std::move(session));
        stage = "after-response failure";
        scenario = 1;
        calls = 0;
        auto second = register_session(withFixtureRequest(config()));
        auto secondStage = declare_request(second);
        const auto secondId = start_request(second, std::move(secondStage));
        bool failedWithoutRetry = false;
        for (int i = 0; i < 1000 && !failedWithoutRetry; ++i)
        {
            try
            {
                (void)request_status(second);
            }
            catch (const ErrorException& failure)
            {
                require(failure.error().type != "request_retry_available",
                        "Post-token failure incorrectly became eligible for retry");
                failedWithoutRetry = true;
            }
            if (!failedWithoutRetry)
                std::this_thread::sleep_for(5ms);
        }
        require(failedWithoutRetry && second.state() == SessionState::closed,
                "Post-token failure did not close the Session");
        bool denied = false;
        try
        {
            (void)retry_request(second, secondId, secondId, 1, 2);
        }
        catch (const std::exception&)
        {
            denied = true;
        }
        require(denied, "Closed Session unexpectedly accepted retry");
        (void)close_session(std::move(second));

        stage = "exhaust retry budget";
        scenario = 2;
        calls = 0;
        auto third = register_session(withFixtureRequest(config()));
        auto thirdStage = declare_request(third);
        const auto thirdId = start_request(third, std::move(thirdStage));
        bool firstFailure = false;
        for (int i = 0; i < 1000 && !firstFailure; ++i)
        {
            try
            {
                (void)request_status(third);
            }
            catch (const ErrorException& failure)
            {
                require(failure.error().type == "request_retry_available",
                        "Initial failure was not eligible for five remaining retries");
                firstFailure = true;
            }
            if (!firstFailure)
                std::this_thread::sleep_for(5ms);
        }
        require(firstFailure, "Initial Request never failed in exhaustion scenario");
        auto previousId = thirdId;
        for (std::uint32_t attempt = 1; attempt <= 5; ++attempt)
        {
            const auto retriedId = retry_request(third, previousId, thirdId, attempt, 5);
            require(retriedId == previousId + 1, "Repeated retry did not retain native turn ID progression");
            bool sawFailure = false;
            for (int i = 0; i < 1000 && !sawFailure; ++i)
            {
                try
                {
                    (void)request_status(third);
                }
                catch (const ErrorException& failure)
                {
                    if (attempt < 5)
                        require(failure.error().type == "request_retry_available",
                                "A still-failing Request lost its remaining retry budget");
                    else
                        require(failure.error().type != "request_retry_available",
                                "Exhausted retry was offered a sixth attempt");
                    sawFailure = true;
                }
                if (!sawFailure)
                    std::this_thread::sleep_for(5ms);
            }
            require(sawFailure, "Repeated retry failed to report its own Request error");
            previousId = retriedId;
        }
        require(third.state() == SessionState::closed && calls == 6,
                "Retry budget did not stop after five continuing failures");
        (void)close_session(std::move(third));
        detail::checked_port(test_event_port(), event_port::Close{registration});
        reader.join();
        if (reader_error)
            std::rethrow_exception(reader_error);
        require(inputs.size() == 9 && inputs[0] == inputs[1] && inputs[3] == inputs[4] &&
                    inputs[3] == inputs[5] && inputs[3] == inputs[6] && inputs[3] == inputs[7] &&
                    inputs[3] == inputs[8],
                "Native retry changed the Request payload or duplicated the user message");
        auto index = [&](const std::string& type)
        {
            for (std::size_t i = 0; i < events.size(); ++i)
                if (events[i].at("type") == type)
                    return i;
            return events.size();
        };
        require(index("request_failed") < index("request_retry_started") &&
                    index("request_retry_started") < index("request_retry_finished") &&
                    index("request_retry_finished") < index("request_finished"),
                "Native retry lifecycle events were emitted in the wrong order");
        const auto retry = events[index("request_retry_started")].at("data");
        require(retry.at("previous_turn_id") == original_id && retry.at("turn_id") == new_id &&
                    retry.at("origin_turn_id") == original_id && retry.at("attempt") == 1 &&
                    retry.at("maximum") == 2,
                "Native retry correlation or attempt count changed");
        require(index("session_finished") < events.size() && index("failed") < events.size() &&
                    index("session_finished") < index("failed"),
                "Recovery success or post-token Session failure is missing");
        require(index("request_retry_exhausted") < events.size(),
                "Native failure after the final retry did not emit exhaustion lifecycle");
        std::cout << "RETRY_REQUEST_PASS: native failure/recovery, exact input, IDs, event ordering\n";
    }
    catch (const std::exception& error)
    {
        std::cerr << stage << ": " << error.what() << '\n';
        result = 1;
        if (reader.joinable())
        {
            detail::checked_port(test_event_port(), event_port::Close{registration});
            reader.join();
        }
    }
    return result;
}
