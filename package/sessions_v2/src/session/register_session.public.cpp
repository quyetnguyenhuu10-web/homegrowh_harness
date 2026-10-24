#include <session_v2>
#include "session_internal.h"
#include "runtime_requirements.h"
#include <context/context.h>
#include <context/tool_result_projection.h>
#include <session/session_state.h>
#include <model_protocol>
#include <error/error.shared_leaf.h>
#include <tool/tool_groups.h>
#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <utility>
namespace sessions_v2::detail
{
namespace
{
        std::uint32_t normalize_timeout_ms(
            int timeout,
            std::string_view name)
        {
            if (timeout == -1)
                return (std::numeric_limits<std::uint32_t>::max)();

            if (timeout <= 0)
            {
                throw std::invalid_argument(
                    std::string(name) + " must be -1 or a positive integer");
            }

            return static_cast<std::uint32_t>(timeout);
        }

}
}
namespace sessions_v2
{
    Session register_session(SessionConfig&& config)
    {
        if (!config.history.is_array())
            throw std::invalid_argument("history must be a message array");
        if (!config.tool_definitions.is_array())
            throw std::invalid_argument("tool_definitions must be an array");
        detail::validate_tool_groups(config.tool_definitions, config.tool_groups);
        if (config.model_id.empty())
            throw std::invalid_argument("model_id must not be empty");
        if (!config.model_multimodal.is_array())
            throw ErrorException(Error{"sessions_v2", "register_session", "validation_error",
                "model_multimodal must be an array", {}, {}});
        for (const auto& modality : config.model_multimodal)
        {
            if (!modality.is_string()
                || (modality != "image" && modality != "video" && modality != "audio")
                || std::count(config.model_multimodal.begin(), config.model_multimodal.end(), modality) != 1)
                throw ErrorException(Error{"sessions_v2", "register_session", "validation_error",
                    "model_multimodal has an unknown or duplicate modality", {{{"modality", modality}}}, {}});
        }
        const bool image_enabled = std::find(config.model_multimodal.begin(),
            config.model_multimodal.end(), "image") != config.model_multimodal.end();
        if (config.endpoint.empty())
            throw std::invalid_argument("endpoint must not be empty");
        if (config.context_limit == 0)
            throw std::invalid_argument("context_limit must be positive");
        if (config.credential_signature.empty())
            throw std::invalid_argument("credential_signature must not be empty");
        if (!config.request_options.is_object())
            throw std::invalid_argument("request_options must be an object");
        if (!config.request_protocol.is_object() || config.request_protocol.empty()
            || !config.request_protocol.contains("request")
            || !config.request_protocol.contains("history_rules")
            || !config.request_protocol.contains("usage_rules")
            || !config.request_protocol.contains("tool_result_rules"))
            throw ErrorException(Error{"sessions_v2", "register_session", "validation_error",
                "V2 request_protocol requires request, history_rules, usage_rules and tool_result_rules", {}, {}});
        // Only the trusted Host knows the asset directory. Provider messages
        // carry content-addressed IDs; never move image bytes through the
        // Session registration frame or persist them in normalized history.
        if (!config.conversation_db_path.empty())
            config.request_protocol["asset_root"] = config.conversation_db_path.string();

        auto runtime_requirements = detail::load_runtime_requirements(config.runtime_path);
        if (std::find(runtime_requirements.allowed_network_access.begin(),
                runtime_requirements.allowed_network_access.end(), config.network)
            == runtime_requirements.allowed_network_access.end())
            throw ErrorException(Error{"sessions_v2", "register_session", "permission_denied",
                "Selected network policy is not listed in runtimev2.toml",
                {{{"field", "runtime.network_access"},
                    {"value", static_cast<std::uint32_t>(config.network)}}}, {}});
        runtime_requirements.network = config.network;
        runtime_requirements.host_loopback = config.host_loopback;
        runtime_requirements.workspace_read_only = config.workspace_read_only;
        std::error_code workspace_code;
        auto workspace_path = std::filesystem::canonical(config.workspace_path, workspace_code);
        if (workspace_code) throw std::filesystem::filesystem_error(
            "canonical(workspace_path)", config.workspace_path, workspace_code);
        for (const auto& definition : config.tool_definitions)
        {
            const auto name = definition.at("function").at("name").get<std::string>();
            if (name == "Terminal") throw ErrorException(Error{"sessions_v2", "register_session",
                "unsupported_tool", "Use separate TerminalRun/Input/Manager/Status/List/Kill/Close tools", {{{"tool", name}}}, {}});
        }

        const std::uint32_t tool_result_timeout_ms = detail::normalize_timeout_ms(
            config.tool_result_timeout_ms,
            "tool_result_timeout_ms");
        const std::uint32_t session_timeout_ms = detail::normalize_timeout_ms(
            config.session_timeout_ms,
            "session_timeout_ms");

        (void)detail::current_messages(config.session_current);

        // DB history retains full tool events; sanitize only the context
        // Session owns before any provider request or usage calculation.
        const auto& tool_result_rules = config.request_protocol.at("tool_result_rules");
        detail::project_tool_messages_for_model(config.history, tool_result_rules);
        detail::project_tool_messages_for_model(config.session_current.at("messages"), tool_result_rules);

        const std::uint64_t fixed_context_estimate = detail::fixed_context_estimate(
            config.tool_definitions, config.context_prompt);
        const std::uint64_t usage_checkpoint = detail::checked_add(
            model_protocol::context_usage::estimate(config.history),
            fixed_context_estimate);

        if (config.mcp_endpoint.empty() != config.mcp_address.empty() || config.mcp_address.size() > 128)
            throw ErrorException(Error{"sessions_v2", "register_session", "validation_error", "MCP route must contain endpoint and address together", {}, {}});
        const auto mcp_owner = config.conversation_id;
        auto data = std::make_unique<detail::SessionData>(
            std::move(config.history),
            std::move(config.session_current),
            std::move(config.tool_definitions),
            std::move(config.tool_groups),
            config.provider,
            std::move(config.endpoint),
            std::move(config.model_id),
            image_enabled,
            std::move(config.request_options),
            std::move(config.request_protocol),
            config.context_limit,
            config.compact_threshold,
            tool_result_timeout_ms,
            session_timeout_ms,
            std::move(config.compaction_prompt),
            std::move(config.context_prompt),
            std::move(workspace_path),
            std::move(runtime_requirements),
            std::move(config.credential_signature),
            std::move(config.terminal_owner_id),
            std::move(config.conversation_db_path),
            std::move(config.conversation_id),
            std::move(config.terminal_delta_endpoint),
            std::move(config.terminal_delta_address),
            fixed_context_estimate,
            usage_checkpoint,
            config.close_token);
        data->mcp_endpoint = std::move(config.mcp_endpoint);
        data->mcp_address = std::move(config.mcp_address);
        data->mcp_conversation_id = mcp_owner;
        return Session(std::move(data));
    }

 }
