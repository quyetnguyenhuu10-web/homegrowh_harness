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

#include <nlohmann/json.hpp>

namespace sessions::detail
{
    struct SessionData final
    {
        SessionData(
            nlohmann::json&& history_value,
            nlohmann::json&& session_current_value,
            nlohmann::json&& tool_definitions_value,
            sessions::TransportProvider provider_value,
            std::string&& endpoint_value,
            std::string&& model_id_value,
            nlohmann::json&& request_options_value,
            nlohmann::json&& request_protocol_value,
            std::uint64_t context_limit_value,
            std::uint64_t compact_threshold_value,
            std::uint32_t tool_result_timeout_ms_value,
            std::uint32_t session_timeout_ms_value,
            std::string&& compaction_prompt_value,
            std::string&& context_prompt_value,
            std::filesystem::path&& workspace_path_value,
            std::filesystem::path&& tool_runtime_executable_value,
            std::filesystem::path&& settings_path_value,
            sandbox::config&& workspace_config_value,
            sandbox::config&& runtime_config_value,
            sandbox::network_access network_access_value,
            std::string&& credential_signature_value,
            std::uint64_t fixed_context_estimate_value,
            std::uint64_t usage_checkpoint_value,
            std::stop_token close_token_value)
            : history(std::move(history_value)),
              session_current(std::move(session_current_value)),
              tool_definitions(std::move(tool_definitions_value)),
              selected_provider(provider_value),
              endpoint(std::move(endpoint_value)),
              model_id(std::move(model_id_value)),
              request_options(std::move(request_options_value)),
              request_protocol(std::move(request_protocol_value)),
              context_limit(context_limit_value),
              compact_threshold(compact_threshold_value),
              tool_result_timeout_ms(tool_result_timeout_ms_value),
              session_timeout_ms(session_timeout_ms_value),
              compaction_prompt(std::move(compaction_prompt_value)),
              context_prompt(std::move(context_prompt_value)),
              workspace_path(std::move(workspace_path_value)),
              tool_runtime_executable(std::move(tool_runtime_executable_value)),
              settings_path(std::move(settings_path_value)),
              workspace_config(std::move(workspace_config_value)),
              runtime_config(std::move(runtime_config_value)),
              network_access(network_access_value),
              credential_signature(std::move(credential_signature_value)),
              fixed_context_estimate(fixed_context_estimate_value),
              usage_checkpoint(usage_checkpoint_value),
              close_token(cancel_source.get_token()),
              tool_handler(
                  workspace_path,
                  tool_runtime_executable,
                  settings_path,
                  tool_definitions,
                  workspace_config,
                  runtime_config,
                  network_access,
                  tool_result_timeout_ms,
                  close_token),
              session_timeout(session_timeout_ms)
        {
            close_callback.emplace(close_token_value,
                std::function<void()>([this] { cancel_source.request_stop(); }));
            cancel_callback.emplace(close_token,
                std::function<void()>([this] { session_timeout.cancel(); }));
        }

        SessionState state = SessionState::request;
        std::uint64_t generation = 0;
        std::uint64_t next_stage_token = 1;
        std::uint64_t active_stage_token = 0;

        nlohmann::json history;
        nlohmann::json session_current;
        nlohmann::json tool_definitions;
        sessions::TransportProvider selected_provider = sessions::TransportProvider::openai;
        std::string endpoint;
        std::string model_id;
        nlohmann::json request_options = nlohmann::json::object();
        nlohmann::json request_protocol = nlohmann::json::object();
        std::uint64_t context_limit = 0;
        std::uint64_t compact_threshold = 0;
        std::uint32_t tool_result_timeout_ms = 0;
        std::uint32_t session_timeout_ms = 0;
        std::string compaction_prompt;
        std::string context_prompt;
        std::filesystem::path workspace_path;
        std::filesystem::path tool_runtime_executable;
        std::filesystem::path settings_path;
        sandbox::config workspace_config;
        sandbox::config runtime_config;
        sandbox::network_access network_access = sandbox::network_access::none;
        std::string credential_signature;
        std::uint64_t fixed_context_estimate = 0;
        std::uint64_t usage_checkpoint = 0;
        bool tool_context_started = false;
        sessions::RequestUsage last_usage = sessions::UsageState::unavailable;
        std::stop_source cancel_source;
        std::stop_token close_token;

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
