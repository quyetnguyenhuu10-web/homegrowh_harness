#include <model_protocol>
#include "request_state.h"
#include "error.h"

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
            RequestState state(sink);
            auto result = state.send(url, authorization, body);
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
