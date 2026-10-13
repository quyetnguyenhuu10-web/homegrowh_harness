#include "request_state.h"
#include "error.h"

namespace model_protocol::endpoint_client
{
    RequestState::RequestState(EventSink sink) : sink_(sink) {}

    Result<void> RequestState::send(
        const std::string& url,
        std::string_view authorization,
        const nlohmann::json& body)
    {
        return sse_.post(
            url, authorization, body,
            this, &RequestState::receive_event, sink_.stop_token);
    }

    Result<void> RequestState::receive_event(void* context, std::string&& event)
    {
        auto* self = static_cast<RequestState*>(context);
        if (self->sink_.on_event == nullptr) return Result<void>::success();

        try
        {
            return self->sink_.on_event(self->sink_.context, std::move(event));
        }
        catch (...)
        {
            return Result<void>::failure(error_detail::capture_exception(
                std::current_exception(), "dispatch_event",
                {{{"api", "EventSink::on_event"}, {"event", event}}}));
        }
    }
}
