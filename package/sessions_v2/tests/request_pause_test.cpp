#include "event_port_fixture.h"
#include <session_v2>
#include <session/session_internal.h>
#include <request/request.compaction.support_public.h>
#include <request/wire_request.h>
#include <error/error.shared_leaf.h>
#include <event_port>
#include <model_protocol>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <thread>
#include <stdexcept>
#include <vector>

namespace
{
using nlohmann::json;
using namespace std::chrono_literals;
std::mutex mutex;
std::condition_variable changed;
std::vector<json> events;
std::atomic<unsigned> sends{0};
bool release_summary = false;
bool summary_started = false;
void require(bool value, const char* message)
{
    if (!value)
        throw std::runtime_error(message);
}
bool seen(const char* type, std::uint64_t id)
{
    for (const auto& event : events)
        if (event.at("type") == type && event.at("data").at("pause_id") == id)
            return true;
    return false;
}
void wait_event(const char* type, std::uint64_t id)
{
    std::unique_lock lock(mutex);
    require(changed.wait_for(lock, 4s, [&] { return seen(type, id); }), "Native pause proof missing");
}
} // namespace

// Exercise the REAL Session compaction orchestrator with an explicit deterministic
// wire primitive. No credential resolution or live endpoint is required.
namespace sessions_v2::detail
{
Result<RequestUsage> send_wire_request(TransportProvider, const std::string&, std::string_view, const json&,
                                       const json&, EventSink sink, std::string_view, WireRequestPort)
{
    const auto index = sends.fetch_add(1);
    if (index == 0)
    {
        {
            std::unique_lock lock(mutex);
            summary_started = true;
            changed.notify_all();
            changed.wait(lock, [] { return release_summary; });
        }
        require(!sink.stop_token.stop_requested(), "Pause cancelled the in-flight summary");
        const auto delivered =
            sink.on_event(sink.context, R"({"choices":[{"delta":{"content":"summary retained"}}]})");
        require(bool(delivered), "Summary event failed");
        if (sink.on_finished)
            require(bool(sink.on_finished(sink.context)), "Summary finish failed");
    }
    return Result<RequestUsage>::success(json{{"context", 12}});
}
} // namespace sessions_v2::detail

int main()
{
    using namespace sessions_v2;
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
                            return;
                        throw std::runtime_error(event.error->message);
                    }
                    std::lock_guard lock(mutex);
                    events.push_back({{"type", (*event.value)->type}, {"data", (*event.value)->data}});
                    changed.notify_all();
                }
            }
            catch (...)
            {
                reader_error = std::current_exception();
            }
        });
    int exit_code = 0;
    try
    {
        detail::RequestDispatch gate{test_event_port()};
        std::ifstream rules_file(std::filesystem::path(HH_TOOL_RULES_DIR).parent_path() /
                                 "history/openai.json");
        require(bool(rules_file), "Missing history protocol");
        const json protocol = {{"request",
                                {{"endpoint", "chat_completions"},
                                 {"input", "messages"},
                                 {"context", "system_message"},
                                 {"tools", "chat_completions"},
                                 {"summary_delta", json::array({"choices", 0u, "delta", "content"})}}},
                               {"history_rules", json::parse(rules_file)},
                               {"usage_rules", json::object()}};
        std::stop_source cancellation;
        std::atomic<bool> success{false};
        std::jthread request(
            [&]
            {
                const auto result = detail::request_with_key(
                    TransportProvider::openai,
                    {&model_protocol::endpoint_client::request,
                     &model_protocol::context_usage::evaluate,
                     &model_protocol::history::convert},
                    "https://example.test/v1/chat/completions", "fixture",
                    "offline", "summarize",
                    {{"messages", json::array({{{"role", "user"}, {"content", "next"}}})}}, json::array(),
                    json::array({{{"role", "user"}, {"content", "history"}}}),
                    EventSink{nullptr, nullptr, nullptr, cancellation.get_token()}, true,
                    EventSink{nullptr, nullptr, nullptr, cancellation.get_token()}, nullptr, {}, "",
                    json::object(), protocol, {}, false, "loop-test", true, &gate);
                success = bool(result);
            });
        struct Cleanup final
        {
            std::stop_source& cancellation;
            ~Cleanup()
            {
                cancellation.request_stop();
                {
                    std::lock_guard lock(mutex);
                    release_summary = true;
                }
                changed.notify_all();
            }
        } cleanup{cancellation};
        {
            std::unique_lock lock(mutex);
            require(changed.wait_for(lock, 4s, [] { return summary_started; }), "Summary never started");
        }
        require(gate.pause(41, "loop-test"), "Pause did not close admission");
        require(!gate.pause(42, "loop-test"), "Repeated Stop changed the pending pause");
        {
            std::lock_guard lock(mutex);
            require(!seen("session_paused", 41), "Paused proof emitted before reaching dispatch wait");
            release_summary = true;
        }
        changed.notify_all();
        wait_event("session_paused", 41);
        require(sends == 1, "Post-summary response bypassed native pause gate");
        require(!cancellation.stop_requested(), "Pause invoked Cancel");
        require(gate.resume(43), "Resume did not open admission");
        request.join();
        require(success && sends == 2, "Resume lost compaction or duplicated a dispatch");
        wait_event("session_resumed", 41);

        require(gate.pause(50, "loop-test"), "Second pause failed");
        std::atomic<bool> cancelled{false};
        std::jthread waiter(
            [&]
            {
                try
                {
                    gate.await_admission(cancellation.get_token());
                }
                catch (const ErrorException& error)
                {
                    cancelled = error.error().type == "cancelled";
                }
            });
        wait_event("session_paused", 50);
        cancellation.request_stop();
        waiter.join();
        require(cancelled, "Close/cancel did not wake paused dispatch");

        std::stop_source timeout_cancel;
        detail::SessionTimeout timeout(80, timeout_cancel);
        timeout.suspend();
        std::this_thread::sleep_for(160ms);
        require(!timeout.expired() && !timeout_cancel.stop_requested(),
                "Pause was limited by Session timeout");
        timeout.resume();
        std::this_thread::sleep_for(120ms);
        require(timeout.expired() && timeout_cancel.stop_requested(),
                "Resume disabled the normal Session deadline");
        std::cout << "Native pause: compaction, proof, idempotency, cancel wake and deadline PASS\n";
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        exit_code = 1;
    }
    detail::checked_port(test_event_port(), event_port::Close{registration});
    reader.join();
    if (reader_error)
    {
        std::cerr << "Pause event reader failed\n";
        return 1;
    }
    return exit_code;
}
