#pragma once

// Native session state uses the public session contract directly. The
// session.h compatibility entry is for the compilation unit owning Session.
#include <session_v2>
#include <session_request.contract.h>
#include <session/runtime_requirements.shared_leaf.h>

#include <session/session_runtime_contract.shared_leaf.h>
#include <mcp_hub_connector.contract.h>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <stop_token>
#include <utility>
#include <set>
#include <deque>
#include <map>
#include <mutex>
#include <atomic>
#include <condition_variable>
#include <chrono>
#include <thread>
#include <exception>

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
// Session failure and deadline are owned by the Session state, which also
// serializes their cancellation and lifecycle transitions.
struct SessionFailure final
{
    std::exception_ptr exception;
    SessionState state = SessionState::closed;
};

void emit_session_failure(const EventPortCapabilities& port, const SessionFailure& failure) noexcept;

class SessionTimeout final
{
  public:
    SessionTimeout(std::uint32_t timeout_ms, std::stop_source& cancellation);
    ~SessionTimeout();
    SessionTimeout(const SessionTimeout&) = delete;
    SessionTimeout& operator=(const SessionTimeout&) = delete;
    void cancel() noexcept;
    void suspend() noexcept;
    void resume() noexcept;
    bool expired() const noexcept { return expired_.load(); }

  private:
    std::mutex mutex_;
    std::condition_variable wake_;
    bool cancelled_ = false;
    bool suspended_ = false;
    std::chrono::steady_clock::time_point suspended_at_;
    std::chrono::steady_clock::time_point deadline_;
    std::atomic<bool> expired_{false};
    std::thread watchdog_;
};

struct SessionData final
{
    SessionData(EventPortCapabilities port_value, nlohmann::json&& history_value, nlohmann::json&& session_current_value,
                nlohmann::json&& tool_definitions_value, nlohmann::json&& tool_groups_value,
                nlohmann::json&& active_tool_definitions_value,
                nlohmann::json&& execution_tool_definitions_value,
                std::set<std::string>&& initially_enabled_tool_groups,
                sessions_v2::TransportProvider provider_value, std::string&& endpoint_value,
                std::string&& model_id_value, bool image_enabled_value,
                nlohmann::json&& request_options_value, nlohmann::json&& request_protocol_value,
                std::uint64_t context_limit_value, std::uint64_t compact_threshold_value,
                std::uint32_t tool_result_timeout_ms_value, std::uint32_t session_timeout_ms_value,
                std::string&& compaction_prompt_value, std::string&& context_prompt_value,
                std::filesystem::path&& workspace_path_value, RuntimeRequirements&& runtime_value,
                std::string&& credential_signature_value, std::string&& terminal_owner_id_value,
                std::filesystem::path&& conversation_db_path_value, std::string&& conversation_id_value,
                std::string&& terminal_delta_endpoint_value, std::string&& terminal_delta_address_value,
                std::uint64_t fixed_context_estimate_value, std::uint64_t usage_checkpoint_value,
                std::stop_token close_token_value, McpHubConnector mcp_hub_connector_value)
        : port(port_value), request_dispatch(port), history(std::move(history_value)), session_current(std::move(session_current_value)),
          tool_definitions(std::move(active_tool_definitions_value)),
          execution_tool_definitions(std::move(execution_tool_definitions_value)),
          base_tool_definitions(std::move(tool_definitions_value)), tool_groups(std::move(tool_groups_value)),
          enabled_tool_groups(std::move(initially_enabled_tool_groups)), selected_provider(provider_value),
          endpoint(std::move(endpoint_value)), model_id(std::move(model_id_value)),
          image_enabled(image_enabled_value), request_options(std::move(request_options_value)),
          request_protocol(std::move(request_protocol_value)), context_limit(context_limit_value),
          compact_threshold(compact_threshold_value), tool_result_timeout_ms(tool_result_timeout_ms_value),
          session_timeout_ms(session_timeout_ms_value), compaction_prompt(std::move(compaction_prompt_value)),
          context_prompt(std::move(context_prompt_value)), terminal_owner_id(terminal_owner_id_value),
          conversation_db_path(conversation_db_path_value), conversation_id(conversation_id_value),
          terminal_delta_endpoint(terminal_delta_endpoint_value),
          terminal_delta_address(terminal_delta_address_value),
          workspace_path(std::move(workspace_path_value)), runtime(std::move(runtime_value)),
          credential_signature(std::move(credential_signature_value)),
          fixed_context_tokens(fixed_context_estimate_value), usage_checkpoint(usage_checkpoint_value),
          close_token(cancel_source.get_token()),
          mcp_hub_connector(mcp_hub_connector_value),
          tool_handler(port, workspace_path, runtime, execution_tool_definitions, tool_result_timeout_ms,
                       close_token, terminal_owner_id_value, conversation_db_path_value,
                       conversation_id_value, terminal_delta_endpoint_value, terminal_delta_address_value),
          batch_tool_handler(port, workspace_path, runtime, execution_tool_definitions, tool_result_timeout_ms,
                             close_token, terminal_owner_id_value, conversation_db_path_value,
                             conversation_id_value, terminal_delta_endpoint_value,
                             terminal_delta_address_value, false),
          session_timeout(session_timeout_ms, cancel_source)
    {
        close_callback.emplace(close_token_value,
                               std::function<void()>([this] { cancel_source.request_stop(); }));
        cancel_callback.emplace(close_token, std::function<void()>([this] { session_timeout.cancel(); }));
    }

    ~SessionData();

    // The native reader may acknowledge a new user message while the
    // executor is committing a Request boundary. Read-only state reports
    // must not race that transition.
    std::atomic<SessionState> state{SessionState::request};
    std::uint64_t generation = 0;
    std::uint64_t next_stage_token = 1;
    std::uint64_t active_stage_token = 0;

    nlohmann::json history;
    nlohmann::json session_current;
    // Exact pre-Request snapshot; a failed unconfirmed Request must not
    // reconstruct user input from SQLite or lose its FIFO intervention IDs.
    nlohmann::json retry_current;
    std::vector<std::pair<std::string, std::string>> retry_applied_messages;
    bool retry_tool_context_started = false;
    bool retry_payload_started = false;
    std::uint32_t retry_attempt = 0;
    std::uint32_t retry_maximum = 0;
    std::uint64_t retry_origin_turn_id = 0;
    nlohmann::json tool_definitions;
    nlohmann::json execution_tool_definitions;
    nlohmann::json base_tool_definitions;
    nlohmann::json tool_groups;
    std::set<std::string> enabled_tool_groups;
    std::optional<std::set<std::string>> pending_tool_groups;
    std::string mcp_endpoint;
    // The Session composition root chooses one native Hub connector; policy
    // and event validation stay with the independent MCP exchange operation.
    McpHubConnector mcp_hub_connector;
    std::string mcp_address;
    std::string mcp_conversation_id;
    nlohmann::json mcp_tools = nlohmann::json::object();
    std::optional<nlohmann::json> pending_mcp_tools;
    sessions_v2::TransportProvider selected_provider = sessions_v2::TransportProvider::openai;
    std::string endpoint;
    std::string model_id;
    // Native-owned logical loop, stable through all Requests of this Session.
    std::string loop_id;
    bool image_enabled = false;
    bool transcript = true;
    nlohmann::json request_options = nlohmann::json::object();
    nlohmann::json request_protocol = nlohmann::json::object();
    std::uint64_t context_limit = 0;
    std::uint64_t compact_threshold = 0;
    std::uint32_t tool_result_timeout_ms = 0;
    std::uint32_t session_timeout_ms = 0;
    std::string compaction_prompt;
    std::string context_prompt;
    std::string terminal_owner_id;
    std::filesystem::path conversation_db_path;
    std::string conversation_id;
    std::string terminal_delta_endpoint;
    std::string terminal_delta_address;
    std::filesystem::path workspace_path;
    RuntimeRequirements runtime;
    // Paths explicitly approved through the trusted grant API, including
    // redundant grants already covered by the writable workspace.
    std::vector<std::filesystem::path> approved_workspace_write_paths;
    // Bind permission to the complete provider-confirmed call. A provider
    // update between Host approval and approve_tool cannot replace the
    // command while retaining its turn/index/child positions.
    struct TerminalUnsandboxedGrant
    {
        nlohmann::json canonical_call;
        std::set<std::uint64_t> child_indices;
    };
    std::map<std::pair<std::uint64_t, std::uint64_t>, TerminalUnsandboxedGrant> terminal_unsandboxed_grants;
    std::string credential_signature;
    RequestRunner request_runner = nullptr;
    std::uint64_t fixed_context_tokens = 0;
    std::uint64_t usage_checkpoint = 0;
    // Before the first provider response, estimate the initial current
    // messages. Afterwards only estimate NEW local additions (tool results
    // and queued user messages). Provider output is already included in
    // the exact usage checkpoint and must never be estimated again.
    std::optional<std::uint64_t> unconfirmed_context_estimate;
    bool tool_context_started = false;
    // Diagnostic cursor only. Initial history/current already belong to
    // the Backend's session_config row; never retain another history copy.
    bool request_payload_started = false;
    nlohmann::json pending_tools_on_cancel = nlohmann::json::array();
    std::exception_ptr pending_tool_capture_failure;
    sessions_v2::RequestUsage last_usage = {{"state", "unavailable"}};
    std::mutex control_mutex;
    const EventPortCapabilities port;
    RequestDispatch request_dispatch;
    std::stop_source cancel_source;
    std::stop_token close_token;

    // A Session-owned mailbox, independent of the Request's provider and
    // ToolWorker locks. Never directly mutate history/current from ingress.
    std::mutex intervention_mutex;
    std::deque<std::pair<std::string, std::string>> pending_user_messages;
    std::map<std::string, std::string> accepted_user_messages;
    // Successfully applied at the previous Request boundary, but not yet
    // witnessed on the next provider Request. Only a native provider
    // response can confirm inclusion for presentation/DB consumers.
    std::vector<std::pair<std::string, std::string>> applied_user_messages;
    bool intervention_accepting = true; // closed atomically at terminal Request EOF

    ToolCallHandler tool_handler;
    // Child calls are reported as individual UI events. Only the parent
    // Execute call is published as a provider/history tool call/result.
    ToolCallHandler batch_tool_handler;
    std::optional<SessionFailure> failure;
    SessionTimeout session_timeout;
    std::optional<std::stop_callback<std::function<void()>>> close_callback;
    std::optional<std::stop_callback<std::function<void()>>> cancel_callback;
    std::unique_ptr<StreamingTurn> streaming_turn;
};

void require_state(SessionData& data, SessionState expected);
void require_not_cancelled(const SessionData& data, const char* operation);
std::uint64_t declare_stage(SessionData& data);
void require_stage(SessionData& data, SessionState expected, std::uint64_t generation, std::uint64_t token);
void commit_stage(SessionData& data, SessionState next_state) noexcept;
void fail_session(SessionData& data, std::exception_ptr exception) noexcept;
} // namespace sessions_v2::detail
