#pragma once
#include <model_protocol>
#include "sse.h"

namespace model_protocol::endpoint_client
{
    class RequestState
    {
    public:
        explicit RequestState(EventSink sink);
        Result<void> send(
            const std::string& url,
            std::string_view authorization,
            const nlohmann::json& body);

    private:
        static Result<void> receive_event(void* context, std::string&& event);

        SSE sse_;
        EventSink sink_;
    };
}
