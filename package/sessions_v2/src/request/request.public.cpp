#include "request.h"
#include "request.compaction.support_public.h"
#include <secrets>
#include <session_v2>
#include <error/error.shared_leaf.h>

#include <nlohmann/json.hpp>

namespace sessions_v2
{
    CompactionResult compact_history(
        const std::string& credential_signature,
        sessions_v2::TransportProvider selected_provider,
        const std::string& endpoint,
        const std::string& model_id,
        std::string_view compaction_prompt,
        const nlohmann::json& history,
        sessions_v2::EventSink summary_sink,
        const nlohmann::json& request_options,
        const nlohmann::json& request_protocol)
    {
        secrets::SecureSecretResult api_key = secrets::resolve_secure(credential_signature);
        if (api_key.error)
        {
            throw ErrorException(detail::dependency_error(
                "compaction", "Credential could not be resolved",
                std::move(*api_key.error)));
        }
        auto response = detail::compact_history_with_key(
            selected_provider,
            endpoint,
            model_id,
            api_key.value->view(),
            compaction_prompt,
            history,
            summary_sink, request_options, request_protocol);
        if (response.error)
        {
            throw ErrorException(detail::dependency_error(
                "compaction", "Provider compaction could not be completed",
                detail::convert_error<Error>(std::move(*response.error))));
        }
        return std::move(*response.value);
    }

    CompactionResult request(
        const std::string& credential_signature,
        sessions_v2::TransportProvider selected_provider,
        const std::string& endpoint,
        const std::string& model_id,
        std::string_view compaction_prompt,
        std::string_view context_prompt,
        const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions,
        bool compact,
        const nlohmann::json& history,
        sessions_v2::EventSink response_sink,
        sessions_v2::EventSink summary_sink,
        CompactionResponse* compaction_response,
        const std::function<void(const nlohmann::json&)>& on_messages,
        const nlohmann::json& request_options,
        const nlohmann::json& request_protocol,
        const std::filesystem::path& workspace_path,
        bool image_enabled)
    {
        secrets::SecureSecretResult api_key =
            secrets::resolve_secure(credential_signature);
        if (api_key.error)
        {
            throw ErrorException(detail::dependency_error(
                "request", "Credential could not be resolved",
                std::move(*api_key.error)));
        }

        auto response = detail::request_with_key(
            selected_provider,
            endpoint,
            model_id,
            api_key.value->view(),
            compaction_prompt,
            session_current,
            tool_definitions,
            history,
            response_sink,
            compact,
            summary_sink,
            compaction_response,
            on_messages,
            context_prompt, request_options, request_protocol, workspace_path, image_enabled);
        if (response.error)
        {
            throw ErrorException(detail::dependency_error(
                "request", "Provider request could not be completed",
                detail::convert_error<Error>(std::move(*response.error))));
        }
        return std::move(*response.value);
    }
}
