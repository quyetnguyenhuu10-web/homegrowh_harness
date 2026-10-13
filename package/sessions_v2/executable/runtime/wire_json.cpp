#include "wire_json.h"
#include "ipc_failure.h"
#include <session_v2>
#include <error/error.h>

#include <optional>
#include <utility>
#include <variant>

namespace sessions_v2_runtime
{
    namespace
    {
        sessions_v2::Error runtime_error(
            std::exception_ptr error, std::string_view operation)
        {
            if (error == nullptr)
                return sessions_v2::detail::exception_error(operation, error, "session_runtime");

            try
            {
                std::rethrow_exception(error);
            }
            catch (const IpcFailure& exception)
            {
                return sessions_v2::detail::convert_error<sessions_v2::Error>(ipc::Error(exception.error()));
            }
            catch (const std::exception& exception)
            {
                return sessions_v2::detail::exception_error(operation, exception, "session_runtime",
                    [operation](std::exception_ptr nested)
                    {
                        return runtime_error(std::move(nested), operation);
                    });
            }
            catch (...)
            {
                return sessions_v2::detail::exception_error(operation, error, "session_runtime");
            }
        }

        template <typename T>
        void put_optional(
            nlohmann::json& target,
            const char* key,
            const std::optional<T>& value)
        {
            if (value.has_value())
                target[key] = *value;
        }
    }

    const char* provider_name(sessions_v2::TransportProvider value) noexcept
    {
        switch (value)
        {
            case sessions_v2::TransportProvider::openai:
                return "openai";
            case sessions_v2::TransportProvider::deepseek:
                return "deepseek";
            case sessions_v2::TransportProvider::bonsai:
                return "bonsai";
        }
        return "unknown";
    }

    const char* session_state_name(
        sessions_v2::SessionState state) noexcept
    {
        switch (state)
        {
            case sessions_v2::SessionState::request:
                return "request";
            case sessions_v2::SessionState::finished:
                return "finished";
            case sessions_v2::SessionState::closed:
                return "closed";
            case sessions_v2::SessionState::streaming:
                return "streaming";
        }
        return "unknown";
    }

    nlohmann::json usage_json(
        const sessions_v2::RequestUsage& usage)
    {
        if (const auto* value =
                std::get_if<sessions_v2::OpenAIUsage>(&usage))
        {
            nlohmann::json result = {
                {"provider", "openai"},
                {"prompt_tokens", value->prompt_tokens},
                {"completion_tokens", value->completion_tokens},
                {"total_tokens", value->total_tokens}
            };

            if (value->prompt_tokens_details.has_value())
            {
                nlohmann::json details = nlohmann::json::object();
                put_optional(
                    details,
                    "audio_tokens",
                    value->prompt_tokens_details->audio_tokens);
                put_optional(
                    details,
                    "cache_write_tokens",
                    value->prompt_tokens_details->cache_write_tokens);
                put_optional(
                    details,
                    "cached_tokens",
                    value->prompt_tokens_details->cached_tokens);
                put_optional(
                    details,
                    "image_tokens",
                    value->prompt_tokens_details->image_tokens);
                put_optional(
                    details,
                    "text_tokens",
                    value->prompt_tokens_details->text_tokens);
                result["prompt_tokens_details"] = std::move(details);
            }

            if (value->completion_tokens_details.has_value())
            {
                nlohmann::json details = nlohmann::json::object();
                put_optional(
                    details,
                    "accepted_prediction_tokens",
                    value->completion_tokens_details
                        ->accepted_prediction_tokens);
                put_optional(
                    details,
                    "audio_tokens",
                    value->completion_tokens_details->audio_tokens);
                put_optional(
                    details,
                    "reasoning_tokens",
                    value->completion_tokens_details->reasoning_tokens);
                put_optional(
                    details,
                    "rejected_prediction_tokens",
                    value->completion_tokens_details
                        ->rejected_prediction_tokens);
                put_optional(
                    details,
                    "text_tokens",
                    value->completion_tokens_details->text_tokens);
                result["completion_tokens_details"] = std::move(details);
            }
            return result;
        }

        if (const auto* value =
                std::get_if<sessions_v2::DeepSeekUsage>(&usage))
        {
            nlohmann::json result = {
                {"provider", "deepseek"},
                {"prompt_tokens", value->prompt_tokens},
                {"completion_tokens", value->completion_tokens},
                {"total_tokens", value->total_tokens},
                {"prompt_cache_hit_tokens",
                    value->prompt_cache_hit_tokens},
                {"prompt_cache_miss_tokens",
                    value->prompt_cache_miss_tokens}
            };

            if (value->prompt_tokens_details.has_value())
            {
                nlohmann::json details = nlohmann::json::object();
                put_optional(
                    details,
                    "cached_tokens",
                    value->prompt_tokens_details->cached_tokens);
                result["prompt_tokens_details"] = std::move(details);
            }

            if (value->completion_tokens_details.has_value())
            {
                nlohmann::json details = nlohmann::json::object();
                put_optional(
                    details,
                    "reasoning_tokens",
                    value->completion_tokens_details->reasoning_tokens);
                result["completion_tokens_details"] = std::move(details);
            }
            return result;
        }

        if (const auto* value =
                std::get_if<sessions_v2::BonsaiUsage>(&usage))
        {
            return nlohmann::json{
                {"provider", "bonsai"},
                {"cache_n", value->cache_n},
                {"prompt_n", value->prompt_n},
                {"prompt_ms", value->prompt_ms},
                {"prompt_per_token_ms", value->prompt_per_token_ms},
                {"prompt_per_second", value->prompt_per_second},
                {"predicted_n", value->predicted_n},
                {"predicted_ms", value->predicted_ms},
                {"predicted_per_token_ms",
                    value->predicted_per_token_ms},
                {"predicted_per_second",
                    value->predicted_per_second}
            };
        }

        return nlohmann::json{{"state", "unavailable"}};
    }

    nlohmann::json error_json(
        std::exception_ptr error, std::string_view operation)
    {
        return runtime_error(std::move(error), operation);
    }
}
