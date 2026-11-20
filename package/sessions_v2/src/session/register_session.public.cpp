#include <session_v2>
#include "session_internal.h"
#include "runtime_requirements.h"
#include <context/checked_add.h>
#include <context/fixed_context_estimate.h>
#include <context/tool_result_projection.h>
#include <context/load_result_text.h>
#include <model_text/model_text.h>
#include <context/model_history_fingerprint.h>
#include <session/session_state.h>
#include <session/new_loop_id.h>
#include <model_protocol>
#include <message_hub/message_hub.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <tool/tool_groups.h>
#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <limits>
#include <set>
#include <stdexcept>
#include <string_view>
#include <string>
#include <unordered_map>
#include <utility>
namespace sessions_v2::detail
{
namespace
{
std::uint32_t normalize_timeout_ms(int timeout, std::string_view name)
{
    if (timeout == -1)
        return (std::numeric_limits<std::uint32_t>::max)();

    if (timeout <= 0)
    {
        throw std::invalid_argument(std::string(name) + " must be -1 or a positive integer");
    }

    return static_cast<std::uint32_t>(timeout);
}

} // namespace

// The Session admission Public operation composes the model protocol's
// estimator with a source-only fixed-context builder; no context leaf owns
// provider policy or imports another library's Public runtime operation.
std::uint64_t fixed_context_estimate(const nlohmann::json& tool_definitions,
                                     std::string_view context_prompt)
{
    auto fixed_context = build_fixed_context(tool_definitions, context_prompt);
    return fixed_context.empty() ? 0 : model_protocol::context_usage::estimate(fixed_context);
}
} // namespace sessions_v2::detail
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
        throw ErrorException(Error{"sessions_v2",
                                   "register_session",
                                   "validation_error",
                                   "model_multimodal must be an array",
                                   {},
                                   {}});
    for (const auto& modality : config.model_multimodal)
    {
        if (!modality.is_string() || (modality != "image" && modality != "video" && modality != "audio") ||
            std::count(config.model_multimodal.begin(), config.model_multimodal.end(), modality) != 1)
            throw ErrorException(Error{"sessions_v2",
                                       "register_session",
                                       "validation_error",
                                       "model_multimodal has an unknown or duplicate modality",
                                       {{{"modality", modality}}},
                                       {}});
    }
    const bool image_enabled = std::find(config.model_multimodal.begin(), config.model_multimodal.end(),
                                         "image") != config.model_multimodal.end();
    if (config.endpoint.empty())
        throw std::invalid_argument("endpoint must not be empty");
    if (config.context_limit == 0)
        throw std::invalid_argument("context_limit must be positive");
    if (config.credential_signature.empty())
        throw std::invalid_argument("credential_signature must not be empty");
    if (!config.request_options.is_object())
        throw std::invalid_argument("request_options must be an object");
    if (!config.request_protocol.is_object() || config.request_protocol.empty() ||
        !config.request_protocol.contains("request") || !config.request_protocol.contains("history_rules") ||
        !config.request_protocol.contains("usage_rules") ||
        !config.request_protocol.contains("tool_result_rules"))
        throw ErrorException(
            Error{"sessions_v2",
                  "register_session",
                  "validation_error",
                  "V2 request_protocol requires request, history_rules, usage_rules and tool_result_rules",
                  {},
                  {}});
    if (config.request_protocol.contains("output_image_rules"))
    {
        auto checked =
            model_protocol::output_images::validate(config.request_protocol.at("output_image_rules"));
        if (checked.error)
            throw ErrorException(detail::convert_error<Error>(std::move(*checked.error)));
    }
    // Only the trusted Host knows the asset directory. Provider messages
    // carry content-addressed IDs; never move image bytes through the
    // Session registration frame or persist them in normalized history.
    if (!config.conversation_db_path.empty())
        config.request_protocol["asset_root"] = config.conversation_db_path.string();

    auto runtime_requirements = detail::load_runtime_requirements(config.runtime_path);
    if (std::find(runtime_requirements.allowed_network_access.begin(),
                  runtime_requirements.allowed_network_access.end(),
                  config.network) == runtime_requirements.allowed_network_access.end())
        throw ErrorException(Error{
            "sessions_v2",
            "register_session",
            "permission_denied",
            "Selected network policy is not listed in runtimev2.toml",
            {{{"field", "runtime.network_access"}, {"value", static_cast<std::uint32_t>(config.network)}}},
            {}});
    runtime_requirements.network = config.network;
    runtime_requirements.host_loopback = config.host_loopback;
    runtime_requirements.workspace_read_only = config.workspace_read_only;
    runtime_requirements.filesystem_permissions = std::move(config.filesystem_permissions);
    std::error_code workspace_code;
    auto workspace_path = std::filesystem::canonical(config.workspace_path, workspace_code);
    if (workspace_code)
        throw std::filesystem::filesystem_error("canonical(workspace_path)", config.workspace_path,
                                                workspace_code);
    for (const auto& definition : config.tool_definitions)
    {
        const auto name = definition.at("function").at("name").get<std::string>();
        if (name == "Terminal")
            throw ErrorException(Error{"sessions_v2",
                                       "register_session",
                                       "unsupported_tool",
                                       "Use separate TerminalRun/Input/Manager/Status/List/Kill/Close tools",
                                       {{{"tool", name}}},
                                       {}});
    }

    const std::uint32_t tool_result_timeout_ms =
        detail::normalize_timeout_ms(config.tool_result_timeout_ms, "tool_result_timeout_ms");
    const std::uint32_t session_timeout_ms =
        detail::normalize_timeout_ms(config.session_timeout_ms, "session_timeout_ms");

    (void)detail::current_messages(config.session_current);

    // DB history retains full tool events; sanitize only the context
    // Session owns before any provider request or usage calculation.
    const auto& tool_result_rules = config.request_protocol.at("tool_result_rules");
    detail::project_tool_messages_for_model(config.history, tool_result_rules);
    detail::project_tool_messages_for_model(config.session_current.at("messages"), tool_result_rules);

    // Every native tool registered by the trusted Host is callable from
    // the first Request. ToolCatalog is schema discovery, never an execution gate.
    std::set<std::string> initially_enabled_tool_groups;
    for (auto it = config.tool_groups.begin(); it != config.tool_groups.end(); ++it)
        initially_enabled_tool_groups.insert(it.key());
    auto active_tool_definitions =
        detail::provider_group_definitions(config.tool_definitions, config.tool_groups);
    auto execution_tool_definitions = config.tool_definitions;
    for (const auto& group : config.tool_groups)
        for (const auto& definition : group)
            execution_tool_definitions.push_back(definition);
    const bool has_previous = config.previous_request_context_usage.has_value();
    if (has_previous != config.previous_history_message_count.has_value() ||
        has_previous != !config.previous_history_fingerprint.empty())
        throw ErrorException(
            Error{"sessions_v2",
                  "register_session",
                  "validation_error",
                  "Previous exact usage requires matching model history count and SHA-256 fingerprint",
                  {},
                  {}});
    if (has_previous &&
        (config.previous_history_fingerprint.size() != 64 ||
         !std::all_of(config.previous_history_fingerprint.begin(), config.previous_history_fingerprint.end(),
                      [](const char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); })))
        throw ErrorException(Error{"sessions_v2",
                                   "register_session",
                                   "validation_error",
                                   "Invalid prior model history SHA-256 fingerprint",
                                   {},
                                   {}});
    // The incoming history is already projected to modelText above.
    // Compare to the LAST native close's model-facing prefix, not raw DB
    // tool JSON. A changed prefix or unexpected tail safely falls back
    // to a fresh estimate instead of carrying an unrelated checkpoint.
    bool exact_history_continuity = false;
    if (has_previous && *config.previous_history_message_count < config.history.size())
    {
        const auto count = static_cast<std::size_t>(*config.previous_history_message_count);
        const bool assistant_tail = std::all_of(
            config.history.begin() + count, config.history.end(), [](const auto& message)
            { return message.is_object() && message.value("role", std::string{}) == "assistant"; });
        exact_history_continuity =
            assistant_tail &&
            detail::model_history_fingerprint(config.history, count) == config.previous_history_fingerprint;
    }
    const std::uint64_t fixed_context_estimate =
        exact_history_continuity
            ? 0
            : detail::fixed_context_estimate(active_tool_definitions, config.context_prompt);
    // Across Session boundaries the trusted Host may replay the exact
    // final provider usage. It already includes history, model output,
    // provider tool schemas and fixed prompt. Only the *new* current user
    // input is estimated by declare_request. Without a validated hint,
    // retain the existing conservative first-Session estimate.
    const std::uint64_t usage_checkpoint =
        exact_history_continuity
            ? *config.previous_request_context_usage
            : detail::checked_add(model_protocol::context_usage::estimate(config.history),
                                  fixed_context_estimate);

    if (config.mcp_endpoint.empty() != config.mcp_address.empty() || config.mcp_address.size() > 128)
        throw ErrorException(Error{"sessions_v2",
                                   "register_session",
                                   "validation_error",
                                   "MCP route must contain endpoint and address together",
                                   {},
                                   {}});
    auto loop_id = detail::new_loop_id();
    const auto mcp_owner = config.conversation_id;
    // Native Session Public owns the EventPort binding. Each Session retains
    // its own immutable four-operation capability across retries and workers.
    const detail::EventPortCapabilities port{
        static_cast<decltype(detail::EventPortCapabilities::register_operation)>(&event_port::port),
        static_cast<decltype(detail::EventPortCapabilities::read_operation)>(&event_port::port),
        static_cast<decltype(detail::EventPortCapabilities::emit_operation)>(&event_port::port),
        static_cast<decltype(detail::EventPortCapabilities::close_operation)>(&event_port::port)};
    auto data = std::make_unique<detail::SessionData>(
        port,
        std::move(config.history), std::move(config.session_current), std::move(config.tool_definitions),
        std::move(config.tool_groups), std::move(active_tool_definitions),
        std::move(execution_tool_definitions), std::move(initially_enabled_tool_groups), config.provider,
        std::move(config.endpoint), std::move(config.model_id), image_enabled,
        std::move(config.request_options), std::move(config.request_protocol), config.context_limit,
        config.compact_threshold, tool_result_timeout_ms, session_timeout_ms,
        std::move(config.compaction_prompt), std::move(config.context_prompt), std::move(workspace_path),
        std::move(runtime_requirements), std::move(config.credential_signature),
        std::move(config.terminal_owner_id), std::move(config.conversation_db_path),
        std::move(config.conversation_id), std::move(config.terminal_delta_endpoint),
        std::move(config.terminal_delta_address), fixed_context_estimate, usage_checkpoint,
        config.close_token, &message_hub::Client::connect);
    data->loop_id = std::move(loop_id);
    data->request_runner = config.request_runner;
    data->transcript = config.transcript;
    data->mcp_endpoint = std::move(config.mcp_endpoint);
    data->mcp_address = std::move(config.mcp_address);
    data->mcp_conversation_id = mcp_owner;
    return Session(std::move(data));
}

} // namespace sessions_v2


namespace sessions_v2::detail
{
// The same Public model-facing text owner projects both new tool results
// and their restored history, preserving the original pair-by-ID order.
void project_tool_messages_for_model(nlohmann::json& messages, const nlohmann::json& rules)
{
    auto checked = model_protocol::tool_results::validate(rules);
    if (!checked)
        throw ErrorException(convert_error<Error>(std::move(*checked.error)));
    if (!messages.is_array())
        return;
    // DB history keeps raw tool_result JSON. Pair its real call ID with
    // the preceding assistant function name so restoring a conversation
    // produces the same text as the original Session tool loop.
    std::unordered_map<std::string, std::string> tool_calls;
    for (auto& message : messages)
    {
        if (!message.is_object())
            continue;
        if (message.value("role", std::string{}) == "assistant" && message.contains("tool_calls") &&
            message.at("tool_calls").is_array())
        {
            for (const auto& call : message.at("tool_calls"))
            {
                if (!call.is_object() || !call.contains("id") || !call.at("id").is_string() ||
                    !call.contains("function") || !call.at("function").is_object())
                    continue;
                const auto& function = call.at("function");
                if (!function.contains("name") || !function.at("name").is_string())
                    continue;
                tool_calls[call.at("id").get<std::string>()] = function.at("name").get<std::string>();
            }
        }
        if (is_projectable_tool_result(message))
        {
            const auto found = tool_calls.find(message.at("tool_call_id").get<std::string>());
            if (found != tool_calls.end())
            {
                model_text::project_named(found->second, message);
                project_load_result_for_model(found->second, message);
            }
        }
        project_tool_result_for_model(message, rules, &model_protocol::tool_results::project);
    }
}
} // namespace sessions_v2::detail
