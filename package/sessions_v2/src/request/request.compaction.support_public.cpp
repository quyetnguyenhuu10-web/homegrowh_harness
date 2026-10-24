#include "request.compaction.support_public.h"
#include <util/build_transcript.h>
#include <util/append_messages.h>
#include <util/build_protocol_request.h>
#include "wire_request.h"
#include <error/error.shared_leaf.h>
#include <string>
#include <string_view>
#include <utility>

namespace sessions_v2::detail
{
    using sessions_v2::TransportProvider;
    using sessions_v2::EventSink;
    using sessions_v2::Result;

    namespace error_detail
    {
        sessions_v2::Error make_error(
            std::string_view operation, std::string_view type,
            std::string_view message, nlohmann::json::array_t data = {})
        {
            return {"sessions_v2", std::string(operation), std::string(type),
                std::string(message), std::move(data), {}};
        }

        sessions_v2::Error capture_exception(
            std::exception_ptr exception, std::string_view operation,
            nlohmann::json::array_t data = {})
        {
            auto error = convert_error<sessions_v2::Error>(
                exception_error(operation, exception));
            for (auto& detail : data) error.data.push_back(std::move(detail));
            return error;
        }

        sessions_v2::Error dependency_error(
            std::string_view operation, std::string_view message,
            sessions_v2::Error&& cause, nlohmann::json::array_t data = {})
        {
            sessions_v2::Error error = make_error(
                operation, "dependency_error", message, std::move(data));
            error.causes.push_back(std::move(cause));
            return error;
        }
    }

    namespace
    {
        struct CurrentSession
        {
            const nlohmann::json* messages = nullptr;
        };

        Result<CurrentSession> current_session(const nlohmann::json& session_current)
        {
            if (session_current.empty())
            {
                return Result<CurrentSession>::success(CurrentSession{});
            }

            if (!session_current.is_object())
            {
                return Result<CurrentSession>::failure(error_detail::make_error(
                    "compaction", "invalid_argument",
                    "session_current must be an object",
                    {{{"field", "session_current"}, {"value", session_current}}}));
            }

            CurrentSession result;

            const auto messages = session_current.find("messages");
            if (messages != session_current.end())
            {
                if (!messages->is_array())
                {
                    return Result<CurrentSession>::failure(error_detail::make_error(
                        "compaction", "invalid_argument",
                        "session_current.messages must be an array",
                        {{{"field", "session_current.messages"}, {"value", *messages}}}));
                }
                result.messages = &*messages;
            }

            return Result<CurrentSession>::success(std::move(result));
        }

        void append_summary_text(
            std::string_view event,
            std::string* summary,
            const nlohmann::json& request_protocol)
        {
            const nlohmann::json payload = nlohmann::json::parse(
                event,
                nullptr,
                false);

            if (payload.is_discarded())
            {
                return;
            }

            const auto& schema = request_protocol.at("request");
            if (schema.contains("summary_event")
                && (!payload.is_object() || !payload.contains("type")
                    || payload.at("type") != schema.at("summary_event")))
                return;
            const auto& steps = schema.at("summary_delta");
            const nlohmann::json* value = &payload;
            for (const auto& step : steps)
            {
                if (step.is_string() && value->is_object())
                {
                    const auto found = value->find(step.get<std::string>());
                    if (found == value->end()) return;
                    value = &*found;
                }
                else if (step.is_number_unsigned() && value->is_array()
                         && step.get<std::size_t>() < value->size())
                    value = &(*value)[step.get<std::size_t>()];
                else
                    return;
            }
            if (value->is_string())
                *summary += value->get_ref<const std::string&>();
        }

        struct SummaryDispatch
        {
            std::string* summary = nullptr;
            const nlohmann::json* request_protocol = nullptr;
            EventSink downstream;
        };

        Result<void> receive_summary_event(void* context, std::string&& event)
        {
            auto* dispatch = static_cast<SummaryDispatch*>(context);
            try
            {
                append_summary_text(event, dispatch->summary, *dispatch->request_protocol);
                if (dispatch->downstream.on_event != nullptr)
                {
                    return dispatch->downstream.on_event(
                        dispatch->downstream.context, std::move(event));
                }
                return Result<void>::success();
            }
            catch (...)
            {
                return Result<void>::failure(error_detail::capture_exception(
                    std::current_exception(), "receive_summary",
                    {{{"event", event}}}));
            }
        }

        Result<void> finish_summary(void* context)
        {
            auto* dispatch = static_cast<SummaryDispatch*>(context);
            if (dispatch->downstream.on_finished != nullptr)
            {
                return dispatch->downstream.on_finished(dispatch->downstream.context);
            }
            return Result<void>::success();
        }

    }

    Result<CompactionResult> compact_history_with_key(
        TransportProvider selected_provider,
        const std::string& endpoint,
        const std::string& model_id,
        std::string_view api_key,
        std::string_view compaction_prompt,
        const nlohmann::json& history,
        EventSink summary_sink,
        const nlohmann::json& request_options,
        const nlohmann::json& request_protocol,
        bool image_enabled)
    {
        try
        {
            if (!request_protocol.is_object() || request_protocol.empty()
                || !request_protocol.contains("request")
                || !request_protocol.contains("history_rules")
                || !request_protocol.contains("usage_rules"))
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "configuration_error", "V2 request_protocol is required"));
            if (!history.is_array() || history.empty())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument", "history must be a non-empty message array",
                    {{{"field", "history"}, {"value", history}}}));
            }
            if (endpoint.empty())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument", "endpoint must not be empty",
                    {{{"field", "endpoint"}, {"value", endpoint}}}));
            }
            if (model_id.empty())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument", "model_id must not be empty",
                    {{{"field", "model_id"}, {"value", model_id}}}));
            }

            // Compaction renders tool calls into a plain user transcript: the
            // normal outgoing-request guard cannot inspect those text spans.
            require_complete_tool_results(history);
            auto built = build_transcript(history);
            if (!built)
            {
                return Result<CompactionResult>::failure(error_detail::dependency_error(
                    "compaction", "Transcript construction failed", std::move(*built.error),
                    {{{"phase", "build_transcript"}}}));
            }
            nlohmann::json transcript = std::move(*built.value);
            nlohmann::json& content = transcript.at("content");
            // For multimodal compaction the first part holds the text
            // transcript; subsequent parts hold actual images, independently
            // converted by the selected vendor's model_protocol history DSL.
            std::string& transcript_content = content.is_array()
                ? content.at(0).at("text").get_ref<std::string&>()
                : content.get_ref<std::string&>();
            transcript_content += "\n\n";
            transcript_content.append(compaction_prompt.data(), compaction_prompt.size());
            if (content.is_array())
                transcript_content +=
                    "\n\nThe attached images are part of the conversation history. "
                    "They are provided after this text in their original encounter "
                    "order. Examine all of them when producing the summary. Preserve "
                    "relevant visual observations and how they relate to the transcript; "
                    "do not assume the text transcript describes every image.";

            nlohmann::json summary_body = build_protocol_request(
                request_protocol, model_id, nlohmann::json::array({transcript}),
                nlohmann::json::array(), {}, request_options, {}, image_enabled);
            std::string summary;
            SummaryDispatch summary_dispatch{&summary, &request_protocol, summary_sink};
            auto summary_request = send_wire_request(
                selected_provider,
                endpoint,
                api_key,
                summary_body,
                request_protocol,
                EventSink{&summary_dispatch, &receive_summary_event, &finish_summary, summary_sink.stop_token});
            if (!summary_request)
            {
                return Result<CompactionResult>::failure(error_detail::dependency_error(
                    "compaction", "Summary request failed", std::move(*summary_request.error),
                    {{{"phase", "summary_request"}, {"model", model_id}}}));
            }
            if (!summary_request.value->is_object()
                || !summary_request.value->contains("context"))
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "protocol_error",
                    "compaction request completed without usage",
                    {{{"phase", "summary_request"}}}));
            }
            if (summary.empty())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "protocol_error", "compaction produced an empty summary",
                    {{{"phase", "summary_request"}}}));
            }

            nlohmann::json compacted_messages = nlohmann::json::array();
            compacted_messages.push_back({{"role", "user"}, {"content", std::move(summary)}});
            return Result<CompactionResult>::success(CompactionResult{
                std::move(compacted_messages), std::move(*summary_request.value)});
        }
        catch (...)
        {
            return Result<CompactionResult>::failure(error_detail::capture_exception(
                std::current_exception(), "compaction",
                {{{"endpoint", endpoint}, {"model", model_id}}}));
        }
    }

    Result<CompactionResult> request_with_key(
        TransportProvider selected_provider,
        const std::string& endpoint,
        const std::string& model_id,
        std::string_view api_key,
        std::string_view compaction_prompt,
        const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions,
        const nlohmann::json& history,
        EventSink response_sink,
        bool compact,
        EventSink summary_sink,
        CompactionResponse* compaction_response,
        const std::function<void(const nlohmann::json&)>& on_messages,
        std::string_view context_prompt,
        const nlohmann::json& request_options,
        const nlohmann::json& request_protocol,
        const std::filesystem::path& workspace_path,
        bool image_enabled)
    {
        try
        {
            if (!request_protocol.is_object() || request_protocol.empty()
                || !request_protocol.contains("request")
                || !request_protocol.contains("history_rules")
                || !request_protocol.contains("usage_rules"))
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "configuration_error", "V2 request_protocol is required"));
            if (compaction_response != nullptr)
            {
                compaction_response->usage = {{"state", "unavailable"}};
            }

            if (!history.empty() && !history.is_array())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument", "history must be a message array",
                    {{{"field", "history"}, {"value", history}}}));
            }
            if (!tool_definitions.empty() && !tool_definitions.is_array())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument", "tool_definitions must be an array",
                    {{{"field", "tool_definitions"}, {"value", tool_definitions}}}));
            }
            if (endpoint.empty())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument", "endpoint must not be empty",
                    {{{"field", "endpoint"}, {"value", endpoint}}}));
            }
            if (model_id.empty())
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument", "model_id must not be empty",
                    {{{"field", "model_id"}, {"value", model_id}}}));
            }

            auto current_result = current_session(session_current);
            if (!current_result)
            {
                return Result<CompactionResult>::failure(std::move(*current_result.error));
            }
            const CurrentSession& current = *current_result.value;
            const bool has_tool_definitions = !tool_definitions.empty();
            const bool has_current_messages =
                current.messages != nullptr && !current.messages->empty();

            if (
                compact &&
                !history.empty() &&
                !has_current_messages &&
                !has_tool_definitions)
            {
                return Result<CompactionResult>::failure(error_detail::make_error(
                    "compaction", "invalid_argument",
                    "compact requires session_current messages or tool_definitions",
                    {{{"field", "session_current"}, {"value", session_current}}}));
            }

            if (!compact || history.empty())
            {
                nlohmann::json request_history = nlohmann::json::array();
                if (!history.empty())
                {
                    append_messages(request_history, history);
                }
                if (current.messages != nullptr)
                {
                    append_messages(request_history, *current.messages);
                }

                nlohmann::json body = build_protocol_request(
                    request_protocol, model_id, request_history,
                    tool_definitions, context_prompt, request_options, workspace_path, image_enabled);

                if (on_messages) on_messages(request_history);

                auto requested = send_wire_request(
                    selected_provider,
                    endpoint,
                    api_key,
                    body,
                    request_protocol,
                    response_sink);

                if (!requested)
                {
                    return Result<CompactionResult>::failure(error_detail::dependency_error(
                        "request", "Response request failed", std::move(*requested.error),
                        {{{"phase", "response_request"}, {"model", model_id}}}));
                }
                return Result<CompactionResult>::success(CompactionResult{
                    std::move(request_history), std::move(*requested.value)});
            }

            auto compacted_history = compact_history_with_key(
                selected_provider, endpoint, model_id, api_key, compaction_prompt,
                history, summary_sink, request_options, request_protocol, image_enabled);
            if (!compacted_history)
                return Result<CompactionResult>::failure(std::move(*compacted_history.error));
            if (compaction_response != nullptr)
                compaction_response->usage = compacted_history.value->usage;

            nlohmann::json compacted_messages = std::move(compacted_history.value->messages);
            if (current.messages != nullptr)
            {
                append_messages(compacted_messages, *current.messages);
            }

            nlohmann::json request_body = build_protocol_request(
                request_protocol, model_id, compacted_messages,
                tool_definitions, context_prompt, request_options, workspace_path, image_enabled);

            if (on_messages) on_messages(compacted_messages);

            auto requested = send_wire_request(
                selected_provider,
                endpoint,
                api_key,
                request_body,
                request_protocol,
                response_sink);

            if (!requested)
            {
                return Result<CompactionResult>::failure(error_detail::dependency_error(
                    "compaction", "Response request failed", std::move(*requested.error),
                    {{{"phase", "response_request"}, {"model", model_id}}}));
            }
            return Result<CompactionResult>::success(CompactionResult{
                std::move(compacted_messages), std::move(*requested.value)});
        }
        catch (...)
        {
            return Result<CompactionResult>::failure(error_detail::capture_exception(
                std::current_exception(), "compaction",
                {{{"endpoint", endpoint}, {"model", model_id}}}));
        }
    }
}
