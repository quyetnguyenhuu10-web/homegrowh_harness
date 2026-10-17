#include <model_protocol>
#include "sse.h"
#include "endpoint_error.shared_leaf.h"

namespace model_protocol::endpoint_client
{
    Result<void> request(
        const std::string& url,
        std::string_view authorization,
        const nlohmann::json& body,
        EventSink sink)
    {
        try
        {
            if (url.empty())
            {
                return Result<void>::failure(error_detail::make_error(
                    "request", "invalid_argument",
                    "URL must not be empty",
                    {{{"field", "url"}, {"url", url}}}));
            }
            SSE transport;
            const auto receive_event = [](void* context, std::string&& event) -> Result<void>
            {
                auto* dispatch = static_cast<EventSink*>(context);
                if (dispatch->on_event == nullptr) return Result<void>::success();
                try
                {
                    return dispatch->on_event(dispatch->context, std::move(event));
                }
                catch (...)
                {
                    return Result<void>::failure(error_detail::capture_exception(
                        std::current_exception(), "dispatch_event",
                        {{{"api", "EventSink::on_event"}, {"event", event}}}));
                }
            };
            auto result = transport.post(url, authorization, body,
                &sink, receive_event, sink.stop_token);
            if (!result)
            {
                return result;
            }
            if (sink.on_finished != nullptr)
            {
                try
                {
                    auto finished = sink.on_finished(sink.context);
                    if (!finished)
                    {
                        return Result<void>::failure(
                            std::move(*finished.error));
                    }
                }
                catch (...)
                {
                    return Result<void>::failure(
                        error_detail::capture_exception(
                            std::current_exception(), "finish_request",
                            {{{"api", "EventSink::on_finished"}, {"url", url}}}));
                }
            }
            return result;
        }
        catch (...)
        {
            return Result<void>::failure(error_detail::capture_exception(
                std::current_exception(), "request", {{{"url", url}, {"body", body}}}));
        }
    }
}
