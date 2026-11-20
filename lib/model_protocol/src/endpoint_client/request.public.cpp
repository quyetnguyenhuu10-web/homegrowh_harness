#include <model_protocol>
#include <algorithm>
#include <set>
#include "sse.h"
#include "endpoint_error.shared_leaf.h"

namespace model_protocol::endpoint_client
{
Result<void> request(const std::string& url, std::string_view authorization, const nlohmann::json& body,
                     EventSink sink, const RequestHeaders& headers)
{
    try
    {
        if (url.empty())
        {
            return Result<void>::failure(error_detail::make_error(
                "request", "invalid_argument", "URL must not be empty", {{{"field", "url"}, {"url", url}}}));
        }
        std::set<std::string> names;
        for (const auto& [name, value] : headers)
        {
            std::string lower;
            bool valid = !name.empty();
            for (const unsigned char c : name)
            {
                const bool alpha = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
                valid = valid && (alpha || (c >= '0' && c <= '9') ||
                                  std::string_view("!#$%&'*+-.^_`|~").find(c) != std::string_view::npos);
                lower.push_back(c >= 'A' && c <= 'Z' ? static_cast<char>(c + ('a' - 'A'))
                                                     : static_cast<char>(c));
            }
            const bool reserved = lower == "authorization" || lower == "proxy-authorization" ||
                                  lower == "host" || lower == "content-length" ||
                                  lower == "transfer-encoding" || lower == "connection" ||
                                  lower == "accept" || lower == "content-type" || lower == "expect" ||
                                  lower == "upgrade" || lower == "trailer";
            const bool unsafe_value = std::any_of(value.begin(), value.end(), [](unsigned char c)
                                                  { return (c < 32 && c != '\t') || c == 127; });
            if (!valid || reserved || unsafe_value || !names.insert(lower).second)
                return Result<void>::failure(error_detail::make_error(
                    "request", "invalid_argument", "Invalid, reserved or duplicate request header",
                    {{{"field", "headers"}, {"header_name", name}}}));
        }
        SSE transport;
        const auto receive_event = [](void* context, std::string&& event) -> Result<void>
        {
            auto* dispatch = static_cast<EventSink*>(context);
            if (dispatch->on_event == nullptr)
                return Result<void>::success();
            try
            {
                return dispatch->on_event(dispatch->context, std::move(event));
            }
            catch (...)
            {
                return Result<void>::failure(
                    error_detail::capture_exception(std::current_exception(), "dispatch_event",
                                                    {{{"api", "EventSink::on_event"}, {"event", event}}}));
            }
        };
        auto result =
            transport.post(url, authorization, body, &sink, receive_event, sink.stop_token, headers);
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
                    return Result<void>::failure(std::move(*finished.error));
                }
            }
            catch (...)
            {
                return Result<void>::failure(
                    error_detail::capture_exception(std::current_exception(), "finish_request",
                                                    {{{"api", "EventSink::on_finished"}, {"url", url}}}));
            }
        }
        return result;
    }
    catch (...)
    {
        return Result<void>::failure(error_detail::capture_exception(std::current_exception(), "request",
                                                                     {{{"url", url}, {"body", body}}}));
    }
}
} // namespace model_protocol::endpoint_client
