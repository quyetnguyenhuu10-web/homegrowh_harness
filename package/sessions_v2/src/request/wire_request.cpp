#include "wire_request.h"

#include <error/error.h>
#include <model_protocol>

#include <optional>
#include <limits>
#include <stdexcept>
#include <string>
#include <utility>

namespace sessions_v2::detail
{
    namespace
    {
        using Json = nlohmann::json;

        const Json* at_path(const Json& root, const Json& path)
        {
            if (!path.is_array())
                throw std::invalid_argument("Protocol usage_parent must be an array");
            const Json* current = &root;
            for (const auto& segment : path)
            {
                if (segment.is_string() && current->is_object())
                {
                    const auto found = current->find(segment.get<std::string>());
                    if (found == current->end()) return nullptr;
                    current = &*found;
                }
                else if (segment.is_number_unsigned() && current->is_array())
                {
                    const auto index = segment.get<std::size_t>();
                    if (index >= current->size()) return nullptr;
                    current = &(*current)[index];
                }
                else
                    return nullptr;
            }
            return current;
        }

        std::uint64_t uint_value(const Json& value, const char* key,
                                 std::uint64_t fallback = 0)
        {
            if (!value.contains(key)) return fallback;
            const auto& item = value.at(key);
            if (!item.is_number_unsigned()
                && !(item.is_number_integer() && item.get<std::int64_t>() >= 0))
                throw std::invalid_argument(std::string("Normalized usage is not uint64: ") + key);
            return item.get<std::uint64_t>();
        }

        sessions_v2::RequestUsage usage_bridge(
            sessions_v2::TransportProvider selected, const Json& normalized)
        {
            const auto context = uint_value(normalized, "context");
            const auto completion = uint_value(normalized, "completion");
            if (completion > context)
                throw std::invalid_argument("Usage completion exceeds calculated context");
            const auto input = context - completion;

            switch (selected)
            {
                case sessions_v2::TransportProvider::openai:
                {
                    sessions_v2::OpenAIUsage usage;
                    usage.prompt_tokens = input;
                    usage.completion_tokens = completion;
                    usage.total_tokens = uint_value(normalized, "total", context);
                    if (normalized.contains("prompt_cache"))
                    {
                        sessions_v2::OpenAIUsage::PromptTokensDetails details;
                        details.cached_tokens = uint_value(normalized, "prompt_cache");
                        usage.prompt_tokens_details = details;
                    }
                    return usage;
                }
                case sessions_v2::TransportProvider::deepseek:
                {
                    sessions_v2::DeepSeekUsage usage;
                    usage.prompt_cache_hit_tokens =
                        uint_value(normalized, "prompt_cache");
                    if (usage.prompt_cache_hit_tokens > input)
                        throw std::invalid_argument("Usage prompt cache exceeds calculated input");
                    usage.prompt_cache_miss_tokens =
                        input - usage.prompt_cache_hit_tokens;
                    usage.prompt_tokens = uint_value(normalized, "prompt", input);
                    usage.completion_tokens = completion;
                    usage.total_tokens = uint_value(normalized, "total", context);
                    return usage;
                }
                case sessions_v2::TransportProvider::bonsai:
                {
                    sessions_v2::BonsaiUsage usage;
                    usage.cache_n = uint_value(normalized, "cache");
                    usage.prompt_n = uint_value(normalized, "prompt");
                    usage.predicted_n = completion;
                    const auto limit = (std::numeric_limits<std::uint64_t>::max)();
                    if (usage.cache_n > limit - usage.prompt_n
                        || usage.cache_n + usage.prompt_n > limit - usage.predicted_n
                        || usage.cache_n + usage.prompt_n + usage.predicted_n != context)
                        throw std::invalid_argument("Bonsai usage formula and normalized values disagree");
                    return usage;
                }
            }
            throw std::invalid_argument("Unsupported usage wire bridge");
        }

        struct Dispatch
        {
            sessions_v2::TransportProvider usage_provider;
            const Json* protocol;
            sessions_v2::EventSink downstream;
            std::optional<sessions_v2::RequestUsage> usage;
        };

        model_protocol::Result<void> receive(void* context, std::string&& event)
        {
            auto& dispatch = *static_cast<Dispatch*>(context);
            try
            {
                if (!event.empty() && event != "[DONE]")
                {
                    const Json payload = Json::parse(event);
                    if (!payload.is_object())
                        throw std::invalid_argument("SSE data payload must be a JSON object");
                    auto error = payload.find("error");
                    if (error != payload.end() && !error->is_null())
                    {
                        auto message = error->is_object()
                            ? error->value("message", "Model returned error event")
                            : std::string("Model returned error event");
                        return model_protocol::Result<void>::failure(model_protocol::Error{
                            "model_protocol", "receive_model_event", "provider_error",
                            std::move(message), {{Json{{"event", payload}}}}, {}});
                    }
                    if (!dispatch.protocol->empty())
                    {
                        const auto& schema = dispatch.protocol->at("request");
                        if (schema.contains("failure_events")
                            && schema.at("failure_events").is_array()
                            && payload.contains("type") && payload.at("type").is_string())
                        {
                            for (const auto& failure_event : schema.at("failure_events"))
                            {
                                if (failure_event == payload.at("type"))
                                {
                                    return model_protocol::Result<void>::failure(model_protocol::Error{
                                        "model_protocol", "receive_model_event", "provider_error",
                                        "Model returned an unsuccessful terminal event",
                                        {{Json{{"event", payload}}}}, {}});
                                }
                            }
                        }
                    }
                    if (!dispatch.protocol->empty())
                    {
                        const auto& schema = dispatch.protocol->at("request");
                        const Json* parent = at_path(payload, schema.at("usage_parent"));
                        const auto endpoint = schema.at("endpoint").get<std::string>();
                        const auto& usage_rule = dispatch.protocol->at("usage_rules").at(endpoint);
                        const Json* usage_object = parent == nullptr
                            ? nullptr : at_path(*parent, usage_rule.at("usage_path"));
                        if (usage_object != nullptr && !usage_object->is_null())
                        {
                            auto normalized = model_protocol::context_usage::evaluate(
                                dispatch.protocol->at("usage_rules"),
                                endpoint, *parent);
                            if (!normalized)
                                return model_protocol::Result<void>::failure(std::move(*normalized.error));
                            dispatch.usage = usage_bridge(dispatch.usage_provider, *normalized.value);
                        }
                    }
                }
                if (dispatch.downstream.on_event)
                {
                    auto emitted = dispatch.downstream.on_event(
                        dispatch.downstream.context, std::move(event));
                    if (!emitted)
                        return model_protocol::Result<void>::failure(
                            convert_error<model_protocol::Error>(std::move(*emitted.error)));
                }
                return model_protocol::Result<void>::success();
            }
            catch (...)
            {
                return model_protocol::Result<void>::failure(
                    convert_error<model_protocol::Error>(
                        exception_error("receive_model_event", std::current_exception())));
            }
        }

        model_protocol::Result<void> finish(void* context)
        {
            auto& dispatch = *static_cast<Dispatch*>(context);
            if (!dispatch.downstream.on_finished)
                return model_protocol::Result<void>::success();
            try
            {
                auto finished = dispatch.downstream.on_finished(dispatch.downstream.context);
                if (!finished)
                    return model_protocol::Result<void>::failure(
                        convert_error<model_protocol::Error>(std::move(*finished.error)));
                return model_protocol::Result<void>::success();
            }
            catch (...)
            {
                return model_protocol::Result<void>::failure(
                    convert_error<model_protocol::Error>(
                        exception_error("finish_model_stream", std::current_exception())));
            }
        }
    }

    sessions_v2::Result<sessions_v2::RequestUsage> send_wire_request(
        sessions_v2::TransportProvider usage_provider,
        const std::string& url,
        std::string_view authorization,
        const nlohmann::json& body,
        const nlohmann::json& request_protocol,
        sessions_v2::EventSink downstream)
    {
        if (!request_protocol.is_object() || request_protocol.empty()
            || !request_protocol.contains("request")
            || !request_protocol.contains("history_rules")
            || !request_protocol.contains("usage_rules"))
        {
            return sessions_v2::Result<sessions_v2::RequestUsage>::failure(sessions_v2::Error{
                "sessions_v2", "send_wire_request", "configuration_error",
                "V2 request_protocol with request, history_rules and usage_rules is required",
                {}, {}});
        }

        Dispatch dispatch{usage_provider, &request_protocol, downstream, std::nullopt};
        auto result = model_protocol::endpoint_client::request(
            url, authorization, body,
            model_protocol::endpoint_client::EventSink{
                &dispatch, &receive, &finish, downstream.stop_token});
        if (!result)
            return sessions_v2::Result<sessions_v2::RequestUsage>::failure(
                convert_error<sessions_v2::Error>(std::move(*result.error)));
        return sessions_v2::Result<sessions_v2::RequestUsage>::success(
            dispatch.usage ? std::move(*dispatch.usage)
                           : sessions_v2::RequestUsage{sessions_v2::UsageState::unavailable});
    }
}
