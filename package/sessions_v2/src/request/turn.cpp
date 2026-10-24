#include "turn.h"
#include <request/request.h>
#include <tool/tool_stream_parser.h>
#include <error/error.shared_leaf.h>

#include <event_port>
#include <error/event_port.h>

#include <atomic>
#include <exception>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>

namespace sessions_v2::detail
{
    namespace
    {
        std::atomic<std::uint64_t> next_stream_id{0};

        enum class ResponseCheckpoint
        {
            none,
            reasoning,
            content,
            tool
        };

        struct ResponseAccumulator
        {
            ResponseCheckpoint checkpoint = ResponseCheckpoint::none;
            std::string reasoning;
            std::string content;
            nlohmann::json output_items = nlohmann::json::array();
        };

        event_port::References stream_references(const std::string& stream_id)
        {
            event_port::References references;
            std::string type = "stream_id";
            std::string value = stream_id;
            references.emplace_back(std::move(type), std::move(value));
            return references;
        }

        struct PortSinkContext
        {
            const std::string* stream_id = nullptr;
            const char* phase = nullptr;
            bool* finished = nullptr;
            ToolStreamParser* tool_parser = nullptr;
            std::uint64_t delta_sequence = 0;
            const std::function<void(const nlohmann::json&)>* on_tools = nullptr;
            const std::function<void()>* on_provider_response = nullptr;
            bool provider_response_observed = false;
            ResponseAccumulator response;
            const nlohmann::json* request_protocol = nullptr;
        };

        event_port::EventPtr publish_port_event(
            const PortSinkContext& context,
            event_port::Level level,
            std::string&& type,
            nlohmann::json&& data)
        {
            return sessions_v2::detail::checked_port(event_port::Emit{
                "provider",
                level,
                std::move(type),
                stream_references(*context.stream_id),
                std::move(data)
            });
        }

        ResponseCheckpoint collect_response_delta(
            PortSinkContext& context,
            std::string_view raw)
        {
            if (raw.empty() || raw == "[DONE]")
                return ResponseCheckpoint::none;

            const nlohmann::json payload = nlohmann::json::parse(
                raw,
                nullptr,
                false);
            if (!payload.is_object())
                return ResponseCheckpoint::none;

            // A stateless Responses continuation must replay the original output
            // items, not only their text deltas. Some Codex streams send no
            // response.output_item.done events: response.completed is authoritative.
            if (payload.value("type", "") == "response.completed"
                && payload.contains("response") && payload["response"].is_object())
            {
                const auto& completed = payload["response"];
                if (completed.value("status", "") == "completed"
                    && completed.contains("output") && completed["output"].is_array())
                    context.response.output_items = completed["output"];
            }
            else if (payload.value("type", "") == "response.output_item.done"
                && payload.contains("item") && payload["item"].is_object())
            {
                // Some Responses-compatible providers omit output_index on
                // item.done. Do not discard the original opaque item (notably
                // reasoning.encrypted_content and assistant phase).
                const auto indexed = payload.contains("output_index")
                    && payload["output_index"].is_number_unsigned();
                const auto index = indexed ? payload["output_index"].get<std::size_t>()
                    : context.response.output_items.size();
                if (index < 4096)
                {
                    while (context.response.output_items.size() <= index)
                        context.response.output_items.push_back(nullptr);
                    context.response.output_items[index] = payload["item"];
                }
            }

            if (context.request_protocol != nullptr && !context.request_protocol->empty())
            {
                const auto& schema = context.request_protocol->at("request");
                if (schema.contains("stream_content") || schema.contains("stream_reasoning"))
                {
                    const bool has_tool = context.tool_parser != nullptr
                        && context.tool_parser->is_tool_event(raw);
                    const auto append = [&](const char* selector, std::string& destination) -> bool
                    {
                        if (!schema.contains(selector)) return false;
                        const auto& field = schema.at(selector);
                        if (!field.is_object() || !field.contains("path")
                            || !field.at("path").is_array())
                            throw std::invalid_argument("Invalid stream field selector");
                        if (field.contains("type")
                            && payload.value("type", "") != field.at("type"))
                            return false;
                        const nlohmann::json* selected = &payload;
                        for (const auto& step : field.at("path"))
                        {
                            if (step.is_string() && selected->is_object())
                            {
                                const auto found = selected->find(step.get<std::string>());
                                if (found == selected->end()) return false;
                                selected = &*found;
                            }
                            else if (step.is_number_unsigned() && selected->is_array()
                                && step.get<std::size_t>() < selected->size())
                                selected = &(*selected)[step.get<std::size_t>()];
                            else
                                return false;
                        }
                        if (!selected->is_string() || selected->get_ref<const std::string&>().empty())
                            return false;
                        destination += selected->get_ref<const std::string&>();
                        return true;
                    };
                    if (append("stream_content", context.response.content))
                        return ResponseCheckpoint::content;
                    if (has_tool) return ResponseCheckpoint::tool;
                    if (append("stream_reasoning", context.response.reasoning))
                        return ResponseCheckpoint::reasoning;
                    return ResponseCheckpoint::none;
                }
            }

            const auto choices = payload.find("choices");
            if (choices == payload.end() || !choices->is_array())
                return ResponseCheckpoint::none;

            bool has_reasoning = false;
            bool has_content = false;
            const bool has_tool = context.tool_parser != nullptr
                && context.tool_parser->is_tool_event(raw);
            for (const auto& choice : *choices)
            {
                if (!choice.is_object())
                    continue;
                const auto delta = choice.find("delta");
                if (delta == choice.end() || !delta->is_object())
                    continue;

                const auto reasoning_content = delta->find("reasoning_content");
                if (reasoning_content != delta->end() && reasoning_content->is_string()
                    && !reasoning_content->get_ref<const std::string&>().empty())
                {
                    context.response.reasoning += reasoning_content->get_ref<const std::string&>();
                    has_reasoning = true;
                }
                else
                {
                    const auto reasoning = delta->find("reasoning");
                    if (reasoning != delta->end() && reasoning->is_string()
                        && !reasoning->get_ref<const std::string&>().empty())
                    {
                        context.response.reasoning += reasoning->get_ref<const std::string&>();
                        has_reasoning = true;
                    }
                }

                const auto content = delta->find("content");
                if (content != delta->end() && content->is_string()
                    && !content->get_ref<const std::string&>().empty())
                {
                    context.response.content += content->get_ref<const std::string&>();
                    has_content = true;
                }

            }

            if (has_content)
                return ResponseCheckpoint::content;
            if (has_tool)
                return ResponseCheckpoint::tool;
            if (has_reasoning)
                return ResponseCheckpoint::reasoning;
            return ResponseCheckpoint::none;
        }

        void publish_snapshot(
            PortSinkContext& context,
            ResponseCheckpoint checkpoint)
        {
            if (std::string_view(context.phase) == "summary")
            {
                if (context.response.content.empty())
                    return;
                publish_port_event(
                    context,
                    event_port::Level::info,
                    "summary_snapshot",
                    nlohmann::json{
                        {"phase", "summary"},
                        {"response", "summary"},
                        {"content", context.response.content}
                    });
                return;
            }

            switch (checkpoint)
            {
                case ResponseCheckpoint::reasoning:
                    if (!context.response.reasoning.empty())
                    {
                        publish_port_event(
                            context,
                            event_port::Level::info,
                            "reasoning_snapshot",
                            nlohmann::json{
                                {"phase", context.phase},
                                {"response", "reasoning"},
                                {"reasoning", context.response.reasoning}
                            });
                    }
                    break;
                case ResponseCheckpoint::content:
                    if (!context.response.content.empty())
                    {
                        publish_port_event(
                            context,
                            event_port::Level::info,
                            "content_snapshot",
                            nlohmann::json{
                                {"phase", context.phase},
                                {"response", "content"},
                                {"content", context.response.content}
                            });
                    }
                    break;
                case ResponseCheckpoint::tool:
                case ResponseCheckpoint::none:
                    break;
            }
        }

        void flush_response_snapshot(PortSinkContext& context)
        {
            if (std::string_view(context.phase) == "summary")
            {
                publish_snapshot(context, ResponseCheckpoint::content);
                return;
            }
            publish_snapshot(context, context.response.checkpoint);
        }

        sessions_v2::Result<void> receive_provider_event(void* raw_context, std::string&& raw)
        {
            try
            {
                auto* context = static_cast<PortSinkContext*>(raw_context);

                // An actual response callback from the provider proves the
                // assembled Request was submitted. Notify BEFORE forwarding
                // its first delta so a consumer can place its user bubble
                // ahead of all model rows. This is not an ingress/queue ACK.
                const auto received = nlohmann::json::parse(raw, nullptr, false);
                const bool error_event = received.is_object()
                    && (received.value("type", "") == "error"
                        || received.value("type", "") == "response.error"
                        || received.value("type", "") == "response.failed"
                        || (received.contains("error") && !received.at("error").is_null()));
                if (!context->provider_response_observed && context->on_provider_response
                    && raw != "[DONE]" && !error_event)
                {
                    context->provider_response_observed = true;
                    (*context->on_provider_response)();
                }

                const ResponseCheckpoint next = collect_response_delta(*context, raw);
                if (std::string_view(context->phase) != "summary"
                    && next != ResponseCheckpoint::none
                    && context->response.checkpoint != ResponseCheckpoint::none
                    && next != context->response.checkpoint)
                {
                    publish_snapshot(*context, context->response.checkpoint);
                }
                if (next != ResponseCheckpoint::none)
                    context->response.checkpoint = next;

                nlohmann::json data = {
                    {"phase", context->phase},
                    {"delta_sequence", context->delta_sequence++},
                    {"raw", std::move(raw)}
                };
                // Activity is derived from the same protocol selectors and
                // ToolStreamParser DSL used for response snapshots/tool calls.
                // Consumers must not parse provider-specific raw SSE again.
                if (std::string_view(context->phase) == "request")
                {
                    switch (next)
                    {
                        case ResponseCheckpoint::reasoning:
                            data["response"] = "reasoning";
                            break;
                        case ResponseCheckpoint::content:
                            data["response"] = "content";
                            break;
                        case ResponseCheckpoint::tool:
                            data["response"] = "tool";
                            break;
                        case ResponseCheckpoint::none:
                            break;
                    }
                }
                const event_port::EventPtr emitted = publish_port_event(
                    *context,
                    event_port::Level::info,
                    "data",
                    std::move(data));

                if (context->tool_parser != nullptr)
                {
                    context->tool_parser->append(
                        emitted->data.at("raw").get_ref<const std::string&>());
                    if (context->on_tools != nullptr && *context->on_tools)
                        (*context->on_tools)(context->tool_parser->snapshot());
                }
                return sessions_v2::Result<void>::success();
            }
            catch (const std::exception& exception)
            {
                return sessions_v2::Result<void>::failure(convert_error<sessions_v2::Error>(
                    exception_error("receive_provider_event", exception)));
            }
            catch (...)
            {
                return sessions_v2::Result<void>::failure(
                    sessions_v2::Error{"sessions_v2", "receive_provider_event", "unknown_exception", "", {}, {}});
            }
        }

        sessions_v2::Result<void> finish_provider_stream(void* raw_context)
        {
            try
            {
                auto* context = static_cast<PortSinkContext*>(raw_context);

                // Some successful provider streams carry no output delta.
                // Native completion still proves delivery of the Request;
                // callback runs before the stream completion event.
                if (!context->provider_response_observed && context->on_provider_response)
                {
                    context->provider_response_observed = true;
                    (*context->on_provider_response)();
                }

                flush_response_snapshot(*context);

                publish_port_event(
                    *context,
                    event_port::Level::info,
                    "finished",
                    nlohmann::json{{"phase", context->phase}});

                if (context->finished != nullptr)
                {
                    *context->finished = true;
                }
                return sessions_v2::Result<void>::success();
            }
            catch (const std::exception& exception)
            {
                return sessions_v2::Result<void>::failure(convert_error<sessions_v2::Error>(
                    exception_error("finish_provider_stream", exception)));
            }
            catch (...)
            {
                return sessions_v2::Result<void>::failure(
                    sessions_v2::Error{"sessions_v2", "finish_provider_stream", "unknown_exception", "", {}, {}});
            }
        }

        sessions_v2::EventSink provider_sink(PortSinkContext* context, std::stop_token stop) noexcept
        {
            return sessions_v2::EventSink{
                context,
                &receive_provider_event,
                &finish_provider_stream,
                stop
            };
        }

        const char* session_failure_phase(SessionState state) noexcept
        {
            switch (state)
            {
                case SessionState::request: return "request";


                case SessionState::finished: return "finished";
                case SessionState::closed: return "closed";
                case SessionState::streaming: return "streaming";
            }
            return "unknown";
        }
    }

    void emit_session_failure(const SessionFailure& failure) noexcept
    {
        try
        {
            const char* phase = session_failure_phase(failure.state);
            nlohmann::json payload = {
                {"phase", phase},
                {"error", exception_error(phase, failure.exception)}
            };
            sessions_v2::detail::checked_port(event_port::Emit{
                "sessions_v2",
                event_port::Level::error,
                "failed",
                {},
                std::move(payload)
            });
        }
        catch (...)
        {
        }
    }

    CompactionResult compact_turn_history(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        sessions_v2::TransportProvider selected_provider,
        std::string_view compaction_prompt,
        const nlohmann::json& history,
        std::stop_token stop,
        const nlohmann::json& request_options,
        const nlohmann::json& request_protocol)
    {
        const std::string stream_id =
            "provider-" + std::to_string(
                next_stream_id.fetch_add(1, std::memory_order_relaxed));
        bool summary_finished = false;
        PortSinkContext summary_context{
            &stream_id,
            "summary",
            &summary_finished,
            nullptr
        };
        summary_context.request_protocol = &request_protocol;
        publish_port_event(
            summary_context,
            event_port::Level::info,
            "started",
            nlohmann::json{{"phase", "summary"}});
        return sessions_v2::compact_history(
            credential_signature,
            selected_provider,
            endpoint,
            model_id,
            compaction_prompt,
            history,
            provider_sink(&summary_context, stop), request_options, request_protocol);
    }

    TurnResult run_turn(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        sessions_v2::TransportProvider selected_provider,
        std::string_view compaction_prompt,
        std::string_view context_prompt,
        const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions,
        bool compact,
        const nlohmann::json& history,
        const std::function<void(const nlohmann::json&)>& on_tools,
        const std::function<void(const nlohmann::json&)>& on_messages,
        std::stop_token stop,
        const nlohmann::json& request_options,
        const nlohmann::json& request_protocol,
        const std::filesystem::path& workspace_path,
        bool image_enabled,
        const std::function<void()>& on_provider_response)
    {
        if (stop.stop_requested())
            throw ErrorException(Error{"sessions_v2", "request", "cancelled",
                "Session cancellation was requested", {}, {}});
        const bool has_summary = compact && !history.empty();
        ToolStreamParser tool_parser(endpoint);

        const std::string stream_id =
            "provider-" + std::to_string(
                next_stream_id.fetch_add(1, std::memory_order_relaxed));

        bool summary_finished = !has_summary;
        PortSinkContext request_context{
            &stream_id,
            "request",
            nullptr,
            &tool_parser
        };
        PortSinkContext summary_context{
            &stream_id,
            "summary",
            &summary_finished,
            nullptr
        };
        request_context.request_protocol = &request_protocol;
        summary_context.request_protocol = &request_protocol;
        request_context.on_tools = &on_tools;
        request_context.on_provider_response = &on_provider_response;

        if (has_summary)
        {
            publish_port_event(
                summary_context,
                event_port::Level::info,
                "started",
                nlohmann::json{{"phase", "summary"}});
        }

        CompactionResult request_result = [&]
        {
            try
            {
                if (stop.stop_requested())
                    throw ErrorException(Error{"sessions_v2", "request", "cancelled",
                        "Session cancellation was requested", {}, {}});
                return sessions_v2::request(
                    credential_signature,
                    selected_provider,
                    endpoint,
                    model_id,
                    compaction_prompt,
                    context_prompt,
                    session_current,
                    tool_definitions,
                    compact,
                    history,
                    provider_sink(&request_context, stop),
                    has_summary
                        ? provider_sink(&summary_context, stop)
                        : sessions_v2::EventSink{},
                    nullptr,
                    on_messages, request_options, request_protocol, workspace_path, image_enabled);
            }
            catch (const ErrorException&)
            {
                // The Session boundary publishes this structured failure once.
                throw;
            }
            catch (const std::exception& error)
            {
                PortSinkContext& context = summary_finished
                    ? request_context
                    : summary_context;

                flush_response_snapshot(context);

                publish_port_event(
                    context,
                    event_port::Level::error,
                    "failed",
                    nlohmann::json{
                        {"phase", context.phase},
                        {"error", exception_error("request", error)}
                    });
                throw;
            }
            catch (...)
            {
                PortSinkContext& context = summary_finished
                    ? request_context
                    : summary_context;

                flush_response_snapshot(context);

                publish_port_event(
                    context,
                    event_port::Level::error,
                    "failed",
                    nlohmann::json{
                        {"phase", context.phase},
                        {"error", exception_error("request", std::current_exception())}
                    });
                throw;
            }
        }();

        if (on_tools) on_tools(tool_parser.snapshot(true));
        return TurnResult{
            std::move(request_result),
            tool_parser.finish(),
            std::move(request_context.response.output_items),
            std::move(request_context.response.content)
        };
    }
}
