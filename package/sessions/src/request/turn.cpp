#include "turn.h"
#include <request/request.h>
#include <tool/tool_stream_parser.h>
#include <error/error.h>

#include <event_port>
#include <error/event_port.h>

#include <atomic>
#include <exception>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>

namespace sessions::detail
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
            ResponseAccumulator response;
        };

        event_port::EventPtr publish_port_event(
            const PortSinkContext& context,
            event_port::Level level,
            std::string&& type,
            nlohmann::json&& data)
        {
            return sessions::detail::checked_port(event_port::Emit{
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

            const auto choices = payload.find("choices");
            if (choices == payload.end() || !choices->is_array())
                return ResponseCheckpoint::none;

            bool has_reasoning = false;
            bool has_content = false;
            bool has_tool = false;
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

                const auto calls = delta->find("tool_calls");
                if (calls != delta->end() && calls->is_array() && !calls->empty())
                    has_tool = true;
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

        provider::Result<void> receive_provider_event(void* raw_context, std::string&& raw)
        {
            try
            {
                auto* context = static_cast<PortSinkContext*>(raw_context);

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
                return provider::Result<void>::success();
            }
            catch (const std::exception& exception)
            {
                return provider::Result<void>::failure(convert_error<provider::Error>(
                    exception_error("receive_provider_event", exception)));
            }
            catch (...)
            {
                return provider::Result<void>::failure(
                    provider::Error{"sessions", "receive_provider_event", "unknown_exception", "", {}, {}});
            }
        }

        provider::Result<void> finish_provider_stream(void* raw_context)
        {
            try
            {
                auto* context = static_cast<PortSinkContext*>(raw_context);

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
                return provider::Result<void>::success();
            }
            catch (const std::exception& exception)
            {
                return provider::Result<void>::failure(convert_error<provider::Error>(
                    exception_error("finish_provider_stream", exception)));
            }
            catch (...)
            {
                return provider::Result<void>::failure(
                    provider::Error{"sessions", "finish_provider_stream", "unknown_exception", "", {}, {}});
            }
        }

        provider::EventSink provider_sink(PortSinkContext* context, std::stop_token stop) noexcept
        {
            return provider::EventSink{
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
            sessions::detail::checked_port(event_port::Emit{
                "sessions",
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

    provider::CompactionResult compact_turn_history(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        provider::Provider selected_provider,
        std::string_view compaction_prompt,
        const nlohmann::json& history,
        std::stop_token stop)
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
        publish_port_event(
            summary_context,
            event_port::Level::info,
            "started",
            nlohmann::json{{"phase", "summary"}});
        return sessions::compact_history(
            credential_signature,
            selected_provider,
            endpoint,
            model_id,
            compaction_prompt,
            history,
            provider_sink(&summary_context, stop));
    }

    TurnResult run_turn(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        provider::Provider selected_provider,
        std::string_view compaction_prompt,
        const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions,
        bool compact,
        const nlohmann::json& history,
        const std::function<void(const nlohmann::json&)>& on_tools,
        const std::function<void(const nlohmann::json&)>& on_messages,
        std::stop_token stop)
    {
        const bool has_summary = compact && !history.empty();
        ToolStreamParser tool_parser;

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
        request_context.on_tools = &on_tools;

        if (has_summary)
        {
            publish_port_event(
                summary_context,
                event_port::Level::info,
                "started",
                nlohmann::json{{"phase", "summary"}});
        }

        provider::CompactionResult request_result = [&]
        {
            try
            {
                return sessions::request(
                    credential_signature,
                    selected_provider,
                    endpoint,
                    model_id,
                    compaction_prompt,
                    session_current,
                    tool_definitions,
                    compact,
                    history,
                    provider_sink(&request_context, stop),
                    has_summary
                        ? provider_sink(&summary_context, stop)
                        : provider::EventSink{},
                    nullptr,
                    on_messages);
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
            tool_parser.finish()
        };
    }
}
