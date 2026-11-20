#pragma once

// Canonical Session Request API and native value result declarations.
// Existing Request and Turn owners include this contract, not one another.

#include <cstdint>
#include <filesystem>
#include <functional>
#include <condition_variable>
#include <mutex>
#include <stop_token>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>
#include <session_v2>
#include <turn_result.contract.h>
#include <event_port_capabilities.contract.h>

namespace sessions_v2::detail
{
// Request admission control is Session-owned. All implementations and locks
// stay with Session internal.cpp; native callers share this sole declaration.
class RequestDispatch final
{
  public:
    explicit RequestDispatch(EventPortCapabilities port) : port_(port) {}
    bool pause(std::uint64_t command_id, std::string_view loop_id);
    bool resume(std::uint64_t command_id);
    void await_admission(std::stop_token cancellation);

  private:
    const EventPortCapabilities port_;
    std::mutex mutex_;
    std::condition_variable changed_;
    bool paused_ = false;
    bool announced_ = false;
    std::uint64_t pause_id_ = 0;
    std::string loop_id_;
};
}

namespace sessions_v2
{
struct CompactionResponse
{
    sessions_v2::RequestUsage usage = {{"state", "unavailable"}};
};

struct CompactionResult
{
    nlohmann::json messages;
    sessions_v2::RequestUsage usage = {{"state", "unavailable"}};
};


CompactionResult compact_history(const std::string& credential_signature,
                                 sessions_v2::TransportProvider selected_provider,
                                 const std::string& endpoint, const std::string& model_id,
                                 std::string_view compaction_prompt, const nlohmann::json& history,
                                 sessions_v2::EventSink summary_sink = {},
                                 const nlohmann::json& request_options = nlohmann::json::object(),
                                 const nlohmann::json& request_protocol = nlohmann::json::object(),
                                 std::string_view loop_id = {});

CompactionResult
request(const std::string& credential_signature, sessions_v2::TransportProvider selected_provider,
        const std::string& endpoint, const std::string& model_id, std::string_view compaction_prompt,
        std::string_view context_prompt, const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions, bool compact, const nlohmann::json& history = {},
        sessions_v2::EventSink response_sink = {}, sessions_v2::EventSink summary_sink = {},
        CompactionResponse* compaction_response = nullptr,
        const std::function<void(const nlohmann::json&)>& on_messages = {},
        const nlohmann::json& request_options = nlohmann::json::object(),
        const nlohmann::json& request_protocol = nlohmann::json::object(),
        const std::filesystem::path& workspace_path = {}, bool image_enabled = false,
        std::string_view loop_id = {}, bool transcript = true, detail::RequestDispatch* dispatch = nullptr);
} // namespace sessions_v2

namespace sessions_v2::detail
{
// The optional deterministic Request test port is a declaration-only
// function signature. A contract must not take the address of the concrete
// Request Public implementation: that introduces a reverse source dependency
// (and a cycle) from every Session consumer back into the Request owner.
// The canonical typed RequestRunner capability is declared in session_v2.
// Public Request operations composing credentials, provider streaming,
// compaction and tool snapshots. Declaration remains accessible to native
// Request tests and the Session Public admission entry.
TurnResult run_turn(EventPortCapabilities port, const std::string& credential_signature, const std::string& endpoint,
                    const std::string& model_id, sessions_v2::TransportProvider selected_provider,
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
                    bool transcript = true, RequestDispatch* dispatch = nullptr,
                    RequestRunner request_runner = nullptr);

CompactionResult compact_turn_history(EventPortCapabilities port, const std::string& credential_signature, const std::string& endpoint,
                                      const std::string& model_id,
                                      sessions_v2::TransportProvider selected_provider,
                                      std::string_view compaction_prompt, const nlohmann::json& history,
                                      std::stop_token stop = {},
                                      const nlohmann::json& request_options = nlohmann::json::object(),
                                      const nlohmann::json& request_protocol = nlohmann::json::object(),
                                      std::string_view loop_id = {});
} // namespace sessions_v2::detail
