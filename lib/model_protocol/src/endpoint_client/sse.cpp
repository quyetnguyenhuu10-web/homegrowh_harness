#include "sse.h"
#include "endpoint_error.shared_leaf.h"

#include <cpr/cpr.h>

#include <charconv>
#include <atomic>
#include <memory>
#include <system_error>

namespace model_protocol::endpoint_client
{
namespace
{
Result<CURLcode> perform_post(CURL* easy, std::stop_token stop)
{
    CURLMcode cleanup_code = CURLM_OK;
    const auto cleanup = [&](CURLM* handle) { cleanup_code = curl_multi_cleanup(handle); };
    std::unique_ptr<CURLM, decltype(cleanup)> multi(curl_multi_init(), cleanup);
    if (!multi)
        return Result<CURLcode>::failure(
            error_detail::make_error("request", "allocation_error", "curl_multi_init returned no handle"));
    const auto native_error = [](const char* api, CURLMcode code)
    {
        return error_detail::make_error(
            "request", "system_error", curl_multi_strerror(code),
            {{{"api", api}, {"code", static_cast<int>(code)}, {"category", "libcurl_multi"}}});
    };
    const CURLMcode added = curl_multi_add_handle(multi.get(), easy);
    std::atomic<CURLMcode> wake_error{CURLM_OK};
    auto result = [&]() -> Result<CURLcode>
    {
        if (added != CURLM_OK)
            return Result<CURLcode>::failure(native_error("curl_multi_add_handle", added));
        std::stop_callback interrupt(stop,
                                     [&]
                                     {
                                         // Thread-safe wakeup interrupts an idle HTTP wait directly.
                                         // The token checks below remain the race/safety guard.
                                         const auto code = curl_multi_wakeup(multi.get());
                                         if (code != CURLM_OK)
                                             wake_error.store(code);
                                     });
        for (;;)
        {
            if (stop.stop_requested())
                return Result<CURLcode>::failure(
                    error_detail::make_error("request", "cancelled", "Request cancellation was requested"));
            int running = 0;
            const auto performed = curl_multi_perform(multi.get(), &running);
            if (performed != CURLM_OK)
                return Result<CURLcode>::failure(native_error("curl_multi_perform", performed));
            int remaining = 0;
            while (const auto* message = curl_multi_info_read(multi.get(), &remaining))
            {
                if (message->msg == CURLMSG_DONE && message->easy_handle == easy)
                    return Result<CURLcode>::success(CURLcode{message->data.result});
            }
            if (running == 0)
                return Result<CURLcode>::failure(error_detail::make_error(
                    "request", "protocol_error", "HTTP transfer ended without a completion result"));
            if (stop.stop_requested())
                continue;
            const auto waited = curl_multi_poll(multi.get(), nullptr, 0, 1000, nullptr);
            if (waited != CURLM_OK)
                return Result<CURLcode>::failure(native_error("curl_multi_poll", waited));
        }
    }();
    const auto retain = [&](Error error)
    {
        if (result.error)
            result.error->causes.push_back(std::move(error));
        else
            result = Result<CURLcode>::failure(std::move(error));
    };
    // The callback has unregistered/joined before reading its error;
    // a concurrent request_stop must not lose the native wakeup cause.
    if (const auto code = wake_error.load(); code != CURLM_OK)
        retain(native_error("curl_multi_wakeup", code));
    if (added == CURLM_OK)
    {
        const auto removed = curl_multi_remove_handle(multi.get(), easy);
        if (removed != CURLM_OK)
            retain(native_error("curl_multi_remove_handle", removed));
    }
    multi.reset();
    if (cleanup_code != CURLM_OK)
        retain(native_error("curl_multi_cleanup", cleanup_code));
    return result;
}

struct EventDispatch
{
    void* context;
    SSE::EventHandler on_event;
    std::optional<Error> error;
    bool http_failure = false;
    std::string status_line;
    std::string reason;
    std::string http_error_body;
};

void receive_header(EventDispatch& dispatch, std::string_view header)
{
    if (!header.starts_with("HTTP/"))
    {
        return;
    }
    while (!header.empty() && (header.back() == '\r' || header.back() == '\n'))
    {
        header.remove_suffix(1);
    }
    const auto first_space = header.find(' ');
    if (first_space == std::string_view::npos)
    {
        return;
    }
    const auto code_end = header.find(' ', first_space + 1);
    const auto code_text =
        header.substr(first_space + 1, code_end == std::string_view::npos ? std::string_view::npos
                                                                          : code_end - first_space - 1);
    long status_code = 0;
    const auto parsed = std::from_chars(code_text.data(), code_text.data() + code_text.size(), status_code);
    if (parsed.ec != std::errc{} || parsed.ptr != code_text.data() + code_text.size())
    {
        return;
    }
    dispatch.http_failure = status_code < 200 || status_code >= 300;
    dispatch.status_line.assign(header);
    dispatch.reason =
        code_end == std::string_view::npos ? std::string{} : std::string(header.substr(code_end + 1));
    dispatch.http_error_body.clear();
}
} // namespace

Result<void> SSE::post(const std::string& url, std::string_view api_key, const nlohmann::json& body,
                       void* context, EventHandler on_event, std::stop_token stop,
                       const RequestHeaders& headers)
{
    try
    {
        EventDispatch dispatch{context, on_event, std::nullopt};
        cpr::Session session;
        session.SetProgressCallback(cpr::ProgressCallback{[stop](auto, auto, auto, auto, std::intptr_t)
                                                          { return !stop.stop_requested(); }});
        session.SetUrl(cpr::Url{url});
        cpr::Header outgoing{{"Accept", "text/event-stream"},
                             {"Content-Type", "application/json"},
                             {"Authorization", std::string(api_key)}};
        for (const auto& [name, value] : headers)
            outgoing.emplace(name, value);
        session.SetHeader(outgoing);
        session.SetBody(cpr::Body{body.dump()});
        session.SetHeaderCallback(cpr::HeaderCallback{
            [&](std::string_view header, std::intptr_t)
            {
                try
                {
                    receive_header(dispatch, header);
                    return true;
                }
                catch (...)
                {
                    dispatch.error = error_detail::capture_exception(
                        std::current_exception(), "receive_header", {{{"header", header}, {"url", url}}});
                    return false;
                }
            }});

        cpr::ServerSentEventCallback sse{[&](cpr::ServerSentEvent&& event, std::intptr_t)
                                         {
                                             if (dispatch.error.has_value())
                                             {
                                                 return false;
                                             }
                                             auto result =
                                                 dispatch.on_event(dispatch.context, std::move(event.data));
                                             if (!result)
                                             {
                                                 dispatch.error = std::move(*result.error);
                                                 return false;
                                             }
                                             return true;
                                         }};

        session.SetWriteCallback(cpr::WriteCallback{[&](std::string_view data, std::intptr_t)
                                                    {
                                                        if (dispatch.error.has_value())
                                                        {
                                                            return false;
                                                        }
                                                        try
                                                        {
                                                            if (dispatch.http_failure)
                                                            {
                                                                dispatch.http_error_body.append(data);
                                                                return true;
                                                            }
                                                            return sse.handleData(data);
                                                        }
                                                        catch (...)
                                                        {
                                                            dispatch.error = error_detail::capture_exception(
                                                                std::current_exception(), "receive_event",
                                                                {{{"chunk", data}, {"url", url}}});
                                                            return false;
                                                        }
                                                    }});

        // CPR owns the handle. Retain CURLcode before CPR maps its enum.
        session.PreparePost();
        const auto curl = session.GetCurlHolder();
        auto transfer = perform_post(curl->handle, stop);
        if (dispatch.error.has_value())
        {
            return Result<void>::failure(std::move(*dispatch.error));
        }
        if (!transfer)
            return Result<void>::failure(std::move(*transfer.error));
        const CURLcode curl_code = *transfer.value;

        std::optional<Error> transport_error;
        if (curl_code != CURLE_OK)
        {
            transport_error = error_detail::make_error(
                "request", "system_error",
                curl->error.front() != '\0' ? curl->error.data() : curl_easy_strerror(curl_code),
                {{{"code", static_cast<int>(curl_code)},
                  {"category", "libcurl"},
                  {"api", "curl_multi_info_read"},
                  {"url", url}}});
            long os_error = 0;
            const CURLcode info_code = curl_easy_getinfo(curl->handle, CURLINFO_OS_ERRNO, &os_error);
            if (info_code != CURLE_OK)
            {
                transport_error->causes.push_back(error_detail::make_error(
                    "read_transport_error", "system_error", curl_easy_strerror(info_code),
                    {{{"code", static_cast<int>(info_code)},
                      {"category", "libcurl"},
                      {"api", "curl_easy_getinfo"}}}));
            }
            else if (os_error != 0)
            {
                transport_error->data.push_back(
                    {{"code", os_error}, {"category", "system"}, {"api", "CURLINFO_OS_ERRNO"}});
            }
        }

        cpr::Response response = session.Complete(curl_code);
        if (transport_error.has_value())
        {
            transport_error->data.push_back({{"code", static_cast<int>(response.error.code)},
                                             {"category", "cpr"},
                                             {"message", response.error.message}});
        }
        if (response.status_code != 0 && (response.status_code < 200 || response.status_code >= 300))
        {
            Error error = error_detail::make_error(
                "request", "http_error",
                "HTTP request failed with status " + std::to_string(response.status_code),
                {{{"status_code", response.status_code},
                  {"status_line", dispatch.status_line.empty() ? response.status_line : dispatch.status_line},
                  {"reason", dispatch.reason.empty() ? response.reason : dispatch.reason},
                  {"body", std::move(dispatch.http_error_body)},
                  {"url", url}}});
            if (transport_error.has_value())
            {
                error.causes.push_back(std::move(*transport_error));
            }
            return Result<void>::failure(std::move(error));
        }
        if (transport_error.has_value())
        {
            if (stop.stop_requested())
            {
                auto cancelled =
                    error_detail::make_error("request", "cancelled", "Request cancellation was requested");
                cancelled.causes.push_back(std::move(*transport_error));
                return Result<void>::failure(std::move(cancelled));
            }
            return Result<void>::failure(std::move(*transport_error));
        }
        return Result<void>::success();
    }
    catch (...)
    {
        return Result<void>::failure(
            error_detail::capture_exception(std::current_exception(), "request", {{{"url", url}}}));
    }
}
} // namespace model_protocol::endpoint_client
