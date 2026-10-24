#pragma once

#include "session.h"

#include <session/session_failure.h>
#include <session/session_timeout.h>
#include <tool/tool_call.h>
#include <session/streaming_turn.h>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <optional>
#include <stop_token>
#include <utility>
#include <set>
#include <deque>
#include <map>
#include <mutex>
#include <atomic>

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    struct SessionData final
    {
        SessionData(
            nlohmann::json&& history_value,
            nlohmann::json&& session_current_value,
            nlohmann::json&& tool_definitions_value,
            nlohmann::json&& tool_groups_value,
            sessions_v2::TransportProvider provider_value,
            std::string&& endpoint_value,
            std::string&& model_id_value,
            bool image_enabled_value,
            nlohmann::json&& request_options_value,
            nlohmann::json&& request_protocol_value,
            std::uint64_t context_limit_value,
            std::uint64_t compact_threshold_value,
            std::uint32_t tool_result_timeout_ms_value,
            std::uint32_t session_timeout_ms_value,
            std::string&& compaction_prompt_value,
            std::string&& context_prompt_value,
            std::filesystem::path&& workspace_path_value,
            RuntimeRequirements&& runtime_value,
            std::string&& credential_signature_value,
            std::string&& terminal_owner_id_value,
            std::filesystem::path&& conversation_db_path_value,
            std::string&& conversation_id_value,
            std::string&& terminal_delta_endpoint_value,
            std::string&& terminal_delta_address_value,
            std::uint64_t fixed_context_estimate_value,
            std::uint64_t usage_checkpoint_value,
            std::stop_token close_token_value)
            : history(std::move(history_value)),
              session_current(std::move(session_current_value)),
              tool_definitions(std::move(tool_definitions_value)),
              base_tool_definitions(tool_definitions),
              tool_groups(std::move(tool_groups_value)),
              selected_provider(provider_value),
              endpoint(std::move(endpoint_value)),
              model_id(std::move(model_id_value)),
              image_enabled(image_enabled_value),
              request_options(std::move(request_options_value)),
              request_protocol(std::move(request_protocol_value)),
              context_limit(context_limit_value),
              compact_threshold(compact_threshold_value),
              tool_result_timeout_ms(tool_result_timeout_ms_value),
              session_timeout_ms(session_timeout_ms_value),
              compaction_prompt(std::move(compaction_prompt_value)),
              context_prompt(std::move(context_prompt_value)),
              workspace_path(std::move(workspace_path_value)),
              runtime(std::move(runtime_value)),
              credential_signature(std::move(credential_signature_value)),
              fixed_context_estimate(fixed_context_estimate_value),
              usage_checkpoint(usage_checkpoint_value),
              close_token(cancel_source.get_token()),
                  tool_handler(
                  workspace_path,
                  runtime,
                  tool_definitions,
                  tool_result_timeout_ms,
                  close_token,
                  terminal_owner_id_value,
                  conversation_db_path_value,
                  conversation_id_value,
                  terminal_delta_endpoint_value,
                  terminal_delta_address_value),
              session_timeout(session_timeout_ms, cancel_source)
        {
            close_callback.emplace(close_token_value,
                std::function<void()>([this] { cancel_source.request_stop(); }));
            cancel_callback.emplace(close_token,
                std::function<void()>([this] { session_timeout.cancel(); }));
        }

        // The native reader may acknowledge a new user message while the
        // executor is committing a Request boundary. Read-only state reports
        // must not race that transition.
        std::atomic<SessionState> state{SessionState::request};
        std::uint64_t generation = 0;
        std::uint64_t next_stage_token = 1;
        std::uint64_t active_stage_token = 0;

        nlohmann::json history;
        nlohmann::json session_current;
        nlohmann::json tool_definitions;
        nlohmann::json base_tool_definitions;
        nlohmann::json tool_groups;
        std::set<std::string> enabled_tool_groups;
        std::optional<std::set<std::string>> pending_tool_groups;
        std::string mcp_endpoint;
        std::string mcp_address;
        std::string mcp_conversation_id;
        nlohmann::json mcp_tools = nlohmann::json::object();
        std::optional<nlohmann::json> pending_mcp_tools;
        sessions_v2::TransportProvider selected_provider = sessions_v2::TransportProvider::openai;
        std::string endpoint;
        std::string model_id;
        bool image_enabled = false;
        nlohmann::json request_options = nlohmann::json::object();
        nlohmann::json request_protocol = nlohmann::json::object();
        std::uint64_t context_limit = 0;
        std::uint64_t compact_threshold = 0;
        std::uint32_t tool_result_timeout_ms = 0;
        std::uint32_t session_timeout_ms = 0;
        std::string compaction_prompt;
        std::string context_prompt;
        std::string runtime_context;
        std::filesystem::path workspace_path;
        RuntimeRequirements runtime;
        std::string credential_signature;
        std::uint64_t fixed_context_estimate = 0;
        std::uint64_t usage_checkpoint = 0;
        bool tool_context_started = false;
        nlohmann::json pending_tools_on_cancel = nlohmann::json::array();
        std::exception_ptr pending_tool_capture_failure;
        sessions_v2::RequestUsage last_usage = {{"state", "unavailable"}};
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
        std::optional<SessionFailure> failure;
        SessionTimeout session_timeout;
        std::optional<std::stop_callback<std::function<void()>>> close_callback;
        std::optional<std::stop_callback<std::function<void()>>> cancel_callback;
        std::unique_ptr<StreamingTurn> streaming_turn;
    };

    void require_state(SessionData& data, SessionState expected);
    void require_not_cancelled(const SessionData& data, const char* operation);
    std::uint64_t declare_stage(SessionData& data);
    void require_stage(
        SessionData& data,
        SessionState expected,
        std::uint64_t generation,
        std::uint64_t token);
    void commit_stage(SessionData& data, SessionState next_state) noexcept;
    void fail_session(
        SessionData& data,
        std::exception_ptr exception) noexcept;
}
