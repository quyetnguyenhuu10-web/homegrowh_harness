#include "http_exchange.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <curl/curl.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <limits>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <utility>

namespace mcp_client::detail
{
    namespace
    {
        constexpr std::size_t max_body_bytes = 8 * 1024 * 1024;
        Error failure(std::string operation, std::string type, std::string message,
            nlohmann::json::array_t data = {})
        {
            return {"mcp_client.http", std::move(operation), std::move(type),
                std::move(message), std::move(data), {}};
        }
        std::string lower(std::string text)
        {
            std::transform(text.begin(), text.end(), text.begin(), [](unsigned char c) {
                return static_cast<char>(std::tolower(c));
            });
            return text;
        }
        std::string trim(std::string_view text)
        {
            const auto start = text.find_first_not_of(" \r\n\t");
            if (start == std::string_view::npos) return {};
            const auto end = text.find_last_not_of(" \r\n\t");
            return std::string(text.substr(start, end - start + 1));
        }
        struct WireBuffer
        {
            std::string body;
            std::string content_type;
            std::string session_id;
            std::string status_line;
            bool overflow = false;
        };
        std::size_t on_body(char* data, std::size_t size, std::size_t nmemb, void* context)
        {
            auto& wire = *static_cast<WireBuffer*>(context);
            if (size && nmemb > std::numeric_limits<std::size_t>::max() / size)
            {
                wire.overflow = true;
                return 0;
            }
            const auto count = size * nmemb;
            if (count > max_body_bytes - wire.body.size())
            {
                wire.overflow = true;
                return 0;
            }
            wire.body.append(data, count);
            return count;
        }
        std::size_t on_header(char* data, std::size_t size, std::size_t nmemb, void* context)
        {
            auto& wire = *static_cast<WireBuffer*>(context);
            if (size && nmemb > std::numeric_limits<std::size_t>::max() / size) return 0;
            const std::string_view line(data, size * nmemb);
            const auto separator = line.find(':');
            if (separator != std::string_view::npos)
            {
                const auto key = lower(std::string(line.substr(0, separator)));
                const auto value = trim(line.substr(separator + 1));
                if (key == "content-type") wire.content_type = lower(value);
                if (key == "mcp-session-id") wire.session_id = value;
            }
            // A subsequent HTTP response (e.g. 100 Continue) must not inherit
            // headers from an earlier response; reset on the next status line.
            if (line.starts_with("HTTP/"))
            {
                wire.content_type.clear();
                wire.session_id.clear();
                wire.status_line = trim(line);
            }
            return size * nmemb;
        }
        struct CurlHeaders
        {
            curl_slist* value = nullptr;
            ~CurlHeaders() { if (value) curl_slist_free_all(value); }
            bool add(const std::string& header)
            {
                auto* next = curl_slist_append(value, header.c_str());
                if (!next) return false;
                value = next;
                return true;
            }
        };
        struct CurlHandle
        {
            CURL* value = curl_easy_init();
            ~CurlHandle() { if (value) curl_easy_cleanup(value); }
        };
        Result<std::vector<nlohmann::json>> decode(const WireBuffer& wire)
        {
            std::vector<nlohmann::json> messages;
            const auto content_type = wire.content_type.substr(0, wire.content_type.find(';'));
            try
            {
                if (content_type == "application/json")
                {
                    const auto message = nlohmann::json::parse(wire.body);
                    if (!message.is_object()) throw std::runtime_error("Expected JSON-RPC object");
                    messages.push_back(message);
                }
                else if (content_type == "text/event-stream")
                {
                    std::string data;
                    const auto append_event = [&]() {
                        if (data.empty()) return;
                        const auto message = nlohmann::json::parse(data);
                        if (!message.is_object()) throw std::runtime_error("Expected SSE JSON-RPC object");
                        messages.push_back(message);
                        data.clear();
                    };
                    std::size_t cursor = 0;
                    while (cursor < wire.body.size())
                    {
                        const auto end = wire.body.find('\n', cursor);
                        auto line = wire.body.substr(cursor,
                            end == std::string::npos ? end : end - cursor);
                        if (!line.empty() && line.back() == '\r') line.pop_back();
                        if (line.empty()) append_event();
                        else if (line.starts_with("data:"))
                        {
                            const auto fragment = line.substr(5);
                            if (!data.empty()) data += '\n';
                            data += fragment.starts_with(" ") ? fragment.substr(1) : fragment;
                        }
                        if (end == std::string::npos) break;
                        cursor = end + 1;
                    }
                    append_event();
                }
                else return Result<std::vector<nlohmann::json>>::failure(
                    failure("decode_response", "protocol_error",
                        "Unsupported MCP HTTP Content-Type",
                        {{{"content_type", wire.content_type}, {"body", wire.body}}}));
                if (messages.empty()) throw std::runtime_error("No MCP JSON-RPC message in response");
                return Result<std::vector<nlohmann::json>>::success(std::move(messages));
            }
            catch (const std::exception& ex)
            {
                return Result<std::vector<nlohmann::json>>::failure(
                    failure("decode_response", "protocol_error", ex.what(),
                        {{{"content_type", wire.content_type}, {"body", wire.body}}}));
            }
        }
    }

    Result<HttpExchange> post_http(const ServerConfig& config,
        const std::string& session_id, const nlohmann::json& message)
    {
        CurlHandle curl;
        if (!curl.value)
            return Result<HttpExchange>::failure(failure(
                "curl_easy_init", "system_error", "Unable to create HTTP client"));
        CurlHeaders headers;
        if (!headers.add("Content-Type: application/json")
            || !headers.add("Accept: application/json, text/event-stream")
            || !headers.add("MCP-Protocol-Version: " + config.protocol_version))
            return Result<HttpExchange>::failure(failure(
                "curl_slist_append", "system_error", "Unable to allocate MCP headers"));
        if (config.protocol_version == "2025-11-25" && !session_id.empty()
            && !headers.add("Mcp-Session-Id: " + session_id))
            return Result<HttpExchange>::failure(failure(
                "curl_slist_append", "system_error", "Unable to allocate session header"));
        if (config.protocol_version == "2026-07-28" && message.contains("method"))
        {
            const auto method = message["method"].get<std::string>();
            if (method.find_first_of("\r\n") != std::string::npos
                || method.find('\0') != std::string::npos)
                return Result<HttpExchange>::failure(failure(
                    "post_http", "validation_error", "Invalid JSON-RPC method for HTTP header"));
            if (!headers.add("Mcp-Method: " + method))
                return Result<HttpExchange>::failure(failure(
                    "curl_slist_append", "system_error", "Unable to allocate method header"));
            if (message.contains("params") && message["params"].is_object()
                && message["params"].contains("name") && message["params"]["name"].is_string())
            {
                const auto name = message["params"]["name"].get<std::string>();
                if (name.find_first_of("\r\n") != std::string::npos
                    || name.find('\0') != std::string::npos)
                    return Result<HttpExchange>::failure(failure(
                        "post_http", "validation_error", "Invalid tool/resource name for HTTP header"));
                if (!headers.add("Mcp-Name: " + name))
                    return Result<HttpExchange>::failure(failure(
                        "curl_slist_append", "system_error", "Unable to allocate name header"));
            }
        }
        for (const auto& [key, value] : config.headers)
        {
            if (key.empty() || key.find_first_of("\r\n:") != std::string::npos
                || key.find('\0') != std::string::npos
                || value.find_first_of("\r\n") != std::string::npos
                || value.find('\0') != std::string::npos)
                return Result<HttpExchange>::failure(
                    failure("post_http", "validation_error", "Invalid HTTP header name or value"));
            const auto name = lower(key);
            if (name == "content-type" || name == "accept" || name == "mcp-protocol-version"
                || name == "mcp-session-id" || name == "mcp-method" || name == "mcp-name")
                return Result<HttpExchange>::failure(
                    failure("post_http", "validation_error", "Cannot override MCP transport headers"));
            if (!headers.add(key + ": " + value))
                return Result<HttpExchange>::failure(failure(
                    "curl_slist_append", "system_error", "Unable to allocate custom header"));
        }
        WireBuffer wire;
        const auto body = message.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace);
        char error_buffer[CURL_ERROR_SIZE]{};
        curl_easy_setopt(curl.value, CURLOPT_ERRORBUFFER, error_buffer);
        curl_easy_setopt(curl.value, CURLOPT_URL, config.url.c_str());
        curl_easy_setopt(curl.value, CURLOPT_POST, 1L);
        curl_easy_setopt(curl.value, CURLOPT_POSTFIELDS, body.data());
        curl_easy_setopt(curl.value, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(body.size()));
        curl_easy_setopt(curl.value, CURLOPT_HTTPHEADER, headers.value);
        curl_easy_setopt(curl.value, CURLOPT_TIMEOUT_MS, static_cast<long>(config.timeout_ms));
        curl_easy_setopt(curl.value, CURLOPT_NOSIGNAL, 1L);
        curl_easy_setopt(curl.value, CURLOPT_FOLLOWLOCATION, 0L);
        curl_easy_setopt(curl.value, CURLOPT_WRITEFUNCTION, on_body);
        curl_easy_setopt(curl.value, CURLOPT_WRITEDATA, &wire);
        curl_easy_setopt(curl.value, CURLOPT_HEADERFUNCTION, on_header);
        curl_easy_setopt(curl.value, CURLOPT_HEADERDATA, &wire);
        const auto code = curl_easy_perform(curl.value);
        if (code != CURLE_OK)
            return Result<HttpExchange>::failure(failure(
                "curl_easy_perform", wire.overflow ? "protocol_error" : "system_error",
                wire.overflow ? "MCP HTTP response exceeds 8 MiB" : curl_easy_strerror(code),
                {{{"api", "curl_easy_perform"}, {"category", "curl"},
                    {"code", static_cast<int>(code)}, {"url", config.url},
                    {"body", wire.body}, {"status_line", wire.status_line}, {"detail", error_buffer}}}));
        long status = 0;
        curl_easy_getinfo(curl.value, CURLINFO_RESPONSE_CODE, &status);
        if (status < 200 || status >= 300)
            return Result<HttpExchange>::failure(failure(
                "post_http", "http_error", "MCP HTTP request failed",
                {{{"status_code", status}, {"status_line", wire.status_line},
                    {"url", config.url}, {"content_type", wire.content_type},
                    {"body", wire.body}}}));
        if (status == 202 && wire.body.empty())
            return Result<HttpExchange>::success({{}, wire.session_id});
        auto decoded = decode(wire);
        if (!decoded) return Result<HttpExchange>::failure(std::move(*decoded.error));
        return Result<HttpExchange>::success(
            {std::move(*decoded.value), std::move(wire.session_id)});
    }

    namespace
    {
        constexpr std::size_t max_endpoint_bytes = 8192;

        struct CurlUrl
        {
            CURLU* value = curl_url();
            ~CurlUrl() { if (value) curl_url_cleanup(value); }
        };

        std::optional<std::string> url_part(CURLU* url, CURLUPart part,
            unsigned int flags = 0)
        {
            char* raw = nullptr;
            if (curl_url_get(url, part, &raw, flags) != CURLUE_OK) return std::nullopt;
            std::string text(raw);
            curl_free(raw);
            return text;
        }

        // Every announced endpoint MUST resolve to the GET stream's origin.
        // libcurl resolves relative paths and normalizes default ports, so a
        // crafted //host/path, userinfo or https->http downgrade cannot pass.
        Result<std::string> same_origin_endpoint(const std::string& source,
            const std::string& candidate)
        {
            if (candidate.empty() || candidate.size() > max_endpoint_bytes
                || candidate.find_first_of("\r\n") != std::string::npos
                || candidate.find('\0') != std::string::npos)
                return Result<std::string>::failure(failure(
                    "validate_endpoint", "validation_error", "Invalid legacy SSE endpoint"));
            CurlUrl origin;
            CurlUrl resolved;
            if (!origin.value || !resolved.value
                || curl_url_set(origin.value, CURLUPART_URL, source.c_str(), 0) != CURLUE_OK
                || curl_url_set(resolved.value, CURLUPART_URL, source.c_str(), 0) != CURLUE_OK
                || curl_url_set(resolved.value, CURLUPART_URL, candidate.c_str(), 0) != CURLUE_OK)
                return Result<std::string>::failure(failure(
                    "validate_endpoint", "validation_error", "Cannot parse legacy SSE URL"));
            const auto source_scheme = url_part(origin.value, CURLUPART_SCHEME);
            const auto target_scheme = url_part(resolved.value, CURLUPART_SCHEME);
            const auto source_host = url_part(origin.value, CURLUPART_HOST);
            const auto target_host = url_part(resolved.value, CURLUPART_HOST);
            const auto source_port = url_part(origin.value, CURLUPART_PORT, CURLU_DEFAULT_PORT);
            const auto target_port = url_part(resolved.value, CURLUPART_PORT, CURLU_DEFAULT_PORT);
            if (!source_scheme || !target_scheme || !source_host || !target_host
                || !source_port || !target_port
                || (lower(*source_scheme) != "http" && lower(*source_scheme) != "https")
                || lower(*source_scheme) != lower(*target_scheme)
                || lower(*source_host) != lower(*target_host)
                || *source_port != *target_port
                || url_part(origin.value, CURLUPART_USER)
                || url_part(origin.value, CURLUPART_PASSWORD)
                || url_part(resolved.value, CURLUPART_USER)
                || url_part(resolved.value, CURLUPART_PASSWORD))
                return Result<std::string>::failure(failure(
                    "validate_endpoint", "validation_error",
                    "Legacy SSE endpoint must share HTTP scheme, host and port",
                    {{{"source_url", source}, {"endpoint", candidate}}}));
            const auto url = url_part(resolved.value, CURLUPART_URL);
            if (!url)
                return Result<std::string>::failure(failure(
                    "validate_endpoint", "validation_error", "Unresolvable legacy SSE endpoint"));
            return Result<std::string>::success(*url);
        }

        Result<void> add_legacy_headers(CurlHeaders& headers,
            const ServerConfig& config, bool is_post, const std::string& last_event_id)
        {
            if (!headers.add(is_post ? "Content-Type: application/json"
                                     : "Accept: text/event-stream"))
                return Result<void>::failure(failure("curl_slist_append", "system_error",
                    "Unable to allocate legacy SSE headers"));
            if (!last_event_id.empty())
            {
                if (last_event_id.size() > 8192
                    || last_event_id.find_first_of("\r\n") != std::string::npos
                    || last_event_id.find('\0') != std::string::npos)
                    return Result<void>::failure(failure(
                        "open_legacy_sse", "validation_error", "Invalid Last-Event-ID"));
                if (!headers.add("Last-Event-ID: " + last_event_id))
                    return Result<void>::failure(failure("curl_slist_append", "system_error",
                        "Unable to allocate Last-Event-ID header"));
            }
            for (const auto& [key, value] : config.headers)
            {
                if (key.empty() || key.find_first_of("\r\n:") != std::string::npos
                    || key.find('\0') != std::string::npos
                    || value.find_first_of("\r\n") != std::string::npos
                    || value.find('\0') != std::string::npos)
                    return Result<void>::failure(failure(
                        "legacy_sse_headers", "validation_error", "Invalid HTTP header name or value"));
                const auto name = lower(key);
                if (name == "accept" || name == "content-type" || name == "last-event-id"
                    || name == "mcp-protocol-version" || name == "mcp-session-id"
                    || name == "mcp-method" || name == "mcp-name")
                    return Result<void>::failure(failure(
                        "legacy_sse_headers", "validation_error", "Cannot override MCP transport headers"));
                if (!headers.add(key + ": " + value))
                    return Result<void>::failure(failure("curl_slist_append", "system_error",
                        "Unable to allocate legacy SSE custom header"));
            }
            return Result<void>::success();
        }

        bool legacy_version(const ServerConfig& config)
        {
            return config.protocol_version == "2024-11-05";
        }
    }

    struct LegacySseSubscription::State
    {
        enum class Mode { legacy, streamable };
        struct QueuedMessage
        {
            nlohmann::json json;
            std::size_t bytes = 0;
        };
        ServerConfig config;
        Mode mode = Mode::legacy;
        std::string session_id;
        std::string resume_id;
        std::string post_endpoint;
        std::string last_id;
        std::deque<QueuedMessage> messages;
        std::size_t queue_bytes = 0;
        std::mutex mutex;
        std::condition_variable condition;
        std::atomic<bool> stop{false};
        bool headers_ready = false;
        bool done = false;
        std::optional<Error> error;
        std::thread worker;

        // Worker-only parser state. CURL delivers arbitrary byte chunks.
        std::string line_buffer;
        bool pending_cr = false;
        bool first_line = true;
        std::string event_type;
        std::string event_data;
        std::string event_id;
        bool has_event_id = false;
        std::string response_body;
        std::string content_type;
        std::string status_line;
        bool overflow = false;

        explicit State(const ServerConfig& server, std::string resume,
            Mode selected = Mode::legacy, std::string session = {})
            : config(server), mode(selected), session_id(std::move(session)),
                resume_id(std::move(resume)), last_id(resume_id) {}

        void fail(Error next)
        {
            {
                std::lock_guard lock(mutex);
                if (!error) error = std::move(next);
            }
            stop.store(true);
            condition.notify_all();
        }

        bool success_status() const
        {
            const auto space = status_line.find(' ');
            return space != std::string::npos && status_line.size() >= space + 4
                && status_line.substr(space + 1, 3) == "200";
        }

        bool dispatch()
        {
            if (event_data.empty())
            {
                event_type.clear();
                event_id.clear();
                has_event_id = false;
                return true;
            }
            const auto kind = event_type.empty() ? "message" : event_type;
            if (kind == "endpoint")
            {
                if (mode == Mode::streamable)
                {
                    fail(failure("listen_streamable_sse", "protocol_error",
                        "2025 Streamable HTTP SSE cannot announce a legacy POST endpoint"));
                    return false;
                }
                const auto url = same_origin_endpoint(config.url, trim(event_data));
                if (!url)
                {
                    fail(std::move(*url.error));
                    return false;
                }
                std::lock_guard lock(mutex);
                if (!post_endpoint.empty() && post_endpoint != *url.value)
                {
                    error = failure("listen_legacy_sse", "protocol_error",
                        "Legacy SSE server changed the POST endpoint");
                    stop.store(true);
                    condition.notify_all();
                    return false;
                }
                // Published to the caller after open(); never mutate again.
                if (post_endpoint.empty()) post_endpoint = std::move(*url.value);
                condition.notify_all();
            }
            else if (kind == "message")
            {
                nlohmann::json parsed;
                try
                {
                    parsed = nlohmann::json::parse(event_data);
                    if (!parsed.is_object())
                        throw std::runtime_error("SSE message must be a JSON-RPC object");
                }
                catch (const std::exception& ex)
                {
                    fail(failure("parse_legacy_sse", "protocol_error", ex.what()));
                    return false;
                }
                std::lock_guard lock(mutex);
                if (mode == Mode::legacy && post_endpoint.empty())
                {
                    error = failure("listen_legacy_sse", "protocol_error",
                        "Received SSE message before endpoint announcement");
                    stop.store(true);
                    condition.notify_all();
                    return false;
                }
                if (event_data.size() > max_body_bytes - queue_bytes)
                {
                    error = failure("listen_legacy_sse", "protocol_error",
                        "Legacy SSE incoming queue exceeds 8 MiB");
                    stop.store(true);
                    condition.notify_all();
                    return false;
                }
                queue_bytes += event_data.size();
                messages.push_back({std::move(parsed), event_data.size()});
                condition.notify_all();
            }
            if (has_event_id)
            {
                std::lock_guard lock(mutex);
                last_id = event_id;
            }
            event_type.clear();
            event_data.clear();
            event_id.clear();
            has_event_id = false;
            return true;
        }

        bool line(std::string_view value)
        {
            // EventSource permits a single UTF-8 BOM at the stream start.
            if (first_line)
            {
                first_line = false;
                if (value.size() >= 3
                    && static_cast<unsigned char>(value[0]) == 0xef
                    && static_cast<unsigned char>(value[1]) == 0xbb
                    && static_cast<unsigned char>(value[2]) == 0xbf)
                    value.remove_prefix(3);
            }
            if (value.empty()) return dispatch();
            if (value.front() == ':') return true; // SSE heartbeat
            const auto separator = value.find(':');
            const auto name = value.substr(0, separator);
            auto content = separator == std::string_view::npos ? std::string_view{}
                : value.substr(separator + 1);
            if (!content.empty() && content.front() == ' ') content.remove_prefix(1);
            if (name == "event") event_type = std::string(content);
            else if (name == "data")
            {
                if (content.size() + 1 > max_body_bytes - event_data.size())
                {
                    fail(failure("parse_legacy_sse", "protocol_error", "SSE event exceeds 8 MiB"));
                    return false;
                }
                event_data.append(content);
                event_data.push_back('\n');
            }
            else if (name == "id" && content.find('\0') == std::string_view::npos)
            {
                has_event_id = true;
                event_id = std::string(content);
            }
            return true;
        }

        static std::size_t on_stream(char* bytes, std::size_t size,
            std::size_t count, void* context)
        {
            auto& self = *static_cast<State*>(context);
            if (size && count > std::numeric_limits<std::size_t>::max() / size)
            {
                self.overflow = true;
                return 0;
            }
            const auto length = size * count;
            if (self.stop.load()) return 0;
            // HTTP error response bodies are retained for diagnostics, but
            // successful SSE traffic is decoded incrementally, never buffered.
            if (!self.success_status()
                || self.content_type.substr(0, self.content_type.find(';'))
                    != "text/event-stream")
            {
                if (length > max_body_bytes - self.response_body.size())
                {
                    self.overflow = true;
                    return 0;
                }
                self.response_body.append(bytes, length);
                return length;
            }
            // SSE line endings are CRLF, LF, or CR; any split between curl
            // callbacks must preserve their meaning (including split CRLF).
            for (std::size_t cursor = 0; cursor < length; ++cursor)
            {
                const auto byte = bytes[cursor];
                if (self.pending_cr)
                {
                    self.pending_cr = false;
                    if (byte == '\n') continue;
                }
                if (byte == '\r' || byte == '\n')
                {
                    if (!self.line(self.line_buffer)) return 0;
                    self.line_buffer.clear();
                    if (byte == '\r') self.pending_cr = true;
                }
                else
                {
                    if (self.line_buffer.size() == max_body_bytes)
                    {
                        self.overflow = true;
                        return 0;
                    }
                    self.line_buffer.push_back(byte);
                }
            }
            return length;
        }

        static std::size_t on_response_header(char* data, std::size_t size,
            std::size_t count, void* context)
        {
            auto& self = *static_cast<State*>(context);
            if (size && count > std::numeric_limits<std::size_t>::max() / size) return 0;
            const std::string_view line(data, size * count);
            if (line.starts_with("HTTP/"))
            {
                self.content_type.clear();
                self.status_line = trim(line);
            }
            const auto separator = line.find(':');
            if (separator != std::string_view::npos
                && lower(std::string(line.substr(0, separator))) == "content-type")
                self.content_type = lower(trim(line.substr(separator + 1)));
            if ((line == "\r\n" || line == "\n") && self.mode == Mode::streamable)
            {
                // The 2025 GET listener has no endpoint event. Its caller
                // can begin issuing POSTs when the SSE response is established.
                if (self.success_status()
                    && self.content_type.substr(0, self.content_type.find(';'))
                    == "text/event-stream")
                {
                    std::lock_guard lock(self.mutex);
                    self.headers_ready = true;
                    self.condition.notify_all();
                }
            }
            return size * count;
        }

        static int on_progress(void* context, curl_off_t, curl_off_t,
            curl_off_t, curl_off_t)
        {
            return static_cast<State*>(context)->stop.load() ? 1 : 0;
        }

        void run()
        {
            CurlHandle curl;
            CurlHeaders headers;
            char error_buffer[CURL_ERROR_SIZE]{};
            const auto prepared = add_legacy_headers(headers, config, false, resume_id);
            if (prepared && mode == Mode::streamable)
            {
                if (!headers.add("MCP-Protocol-Version: 2025-11-25")
                    || (!session_id.empty()
                        && !headers.add("Mcp-Session-Id: " + session_id)))
                {
                    fail(failure("curl_slist_append", "system_error",
                        "Unable to allocate Streamable HTTP subscription headers"));
                }
            }
            if (!curl.value || !prepared)
            {
                fail(!curl.value
                    ? failure("curl_easy_init", "system_error", "Unable to create SSE client")
                    : std::move(*prepared.error));
            }
            else if (!stop.load())
            {
                curl_easy_setopt(curl.value, CURLOPT_ERRORBUFFER, error_buffer);
                curl_easy_setopt(curl.value, CURLOPT_URL, config.url.c_str());
                curl_easy_setopt(curl.value, CURLOPT_HTTPGET, 1L);
                curl_easy_setopt(curl.value, CURLOPT_HTTPHEADER, headers.value);
                curl_easy_setopt(curl.value, CURLOPT_CONNECTTIMEOUT_MS,
                    static_cast<long>(config.timeout_ms));
                curl_easy_setopt(curl.value, CURLOPT_TIMEOUT_MS, 0L);
                curl_easy_setopt(curl.value, CURLOPT_NOSIGNAL, 1L);
                curl_easy_setopt(curl.value, CURLOPT_FOLLOWLOCATION, 0L);
                curl_easy_setopt(curl.value, CURLOPT_PROTOCOLS_STR, "http,https");
                curl_easy_setopt(curl.value, CURLOPT_WRITEFUNCTION, on_stream);
                curl_easy_setopt(curl.value, CURLOPT_WRITEDATA, this);
                curl_easy_setopt(curl.value, CURLOPT_HEADERFUNCTION, on_response_header);
                curl_easy_setopt(curl.value, CURLOPT_HEADERDATA, this);
                curl_easy_setopt(curl.value, CURLOPT_NOPROGRESS, 0L);
                curl_easy_setopt(curl.value, CURLOPT_XFERINFOFUNCTION, on_progress);
                curl_easy_setopt(curl.value, CURLOPT_XFERINFODATA, this);
                const auto status = curl_easy_perform(curl.value);
                long http_status = 0;
                curl_easy_getinfo(curl.value, CURLINFO_RESPONSE_CODE, &http_status);
                if (!stop.load() && status != CURLE_OK)
                    fail(failure("listen_legacy_sse", overflow ? "protocol_error" : "system_error",
                        overflow ? "MCP SSE event exceeds 8 MiB" : curl_easy_strerror(status),
                        {{{"api", "curl_easy_perform"}, {"category", "curl"},
                            {"code", static_cast<int>(status)}, {"url", config.url},
                            {"detail", error_buffer}, {"status_line", status_line}}}));
                else if (!stop.load() && (http_status < 200 || http_status >= 300))
                    fail(failure("listen_legacy_sse", "http_error", "SSE GET request failed",
                        {{{"status_code", http_status}, {"url", config.url},
                            {"status_line", status_line}, {"body", response_body}}}));
                else if (!stop.load() && content_type.substr(0, content_type.find(';'))
                    != "text/event-stream")
                    fail(failure("listen_legacy_sse", "protocol_error", "Expected text/event-stream",
                        {{{"content_type", content_type}, {"url", config.url},
                            {"body", response_body}}}));
                else if (!stop.load())
                    fail(failure("listen_legacy_sse", "transport_closed",
                        "Legacy SSE subscription ended; explicit reconnect required",
                        {{{"url", config.url}}}));
            }
            {
                std::lock_guard lock(mutex);
                done = true;
            }
            condition.notify_all();
        }
    };

    LegacySseSubscription::LegacySseSubscription(std::unique_ptr<State> state)
        : state_(std::move(state)) {}

    LegacySseSubscription::~LegacySseSubscription() { cancel(); }

    const std::string& LegacySseSubscription::endpoint() const noexcept
    {
        return state_->post_endpoint;
    }

    std::string LegacySseSubscription::last_event_id() const
    {
        std::lock_guard lock(state_->mutex);
        return state_->last_id;
    }

    Result<nlohmann::json> LegacySseSubscription::receive(std::uint32_t timeout_ms)
    {
        std::unique_lock lock(state_->mutex);
        if (!state_->condition.wait_for(lock, std::chrono::milliseconds(timeout_ms), [&] {
            return !state_->messages.empty() || state_->done || state_->error.has_value()
                || state_->stop.load();
        }))
            return Result<nlohmann::json>::failure(failure(
                "receive_legacy_sse", "timeout", "Waiting for legacy SSE message timed out"));
        if (!state_->messages.empty())
        {
            auto next = std::move(state_->messages.front());
            state_->queue_bytes -= next.bytes;
            state_->messages.pop_front();
            return Result<nlohmann::json>::success(std::move(next.json));
        }
        if (state_->error)
            return Result<nlohmann::json>::failure(*state_->error);
        return Result<nlohmann::json>::failure(failure(
            "receive_legacy_sse", "state_error", "Legacy SSE subscription is closed"));
    }

    void LegacySseSubscription::cancel() noexcept
    {
        if (!state_) return;
        state_->stop.store(true);
        state_->condition.notify_all();
        if (state_->worker.joinable()) state_->worker.join();
    }

    Result<std::unique_ptr<LegacySseSubscription>> open_legacy_sse(
        const ServerConfig& config, const std::string& last_event_id)
    {
        using ResultType = Result<std::unique_ptr<LegacySseSubscription>>;
        if (!legacy_version(config) || config.timeout_ms == 0)
            return ResultType::failure(failure("open_legacy_sse", "validation_error",
                "Legacy SSE requires explicit MCP protocol version 2024-11-05 and timeout"));
        const auto verified = same_origin_endpoint(config.url, config.url);
        if (!verified) return ResultType::failure(std::move(*verified.error));
        if (last_event_id.size() > 8192
            || last_event_id.find_first_of("\r\n") != std::string::npos
            || last_event_id.find('\0') != std::string::npos)
            return ResultType::failure(failure("open_legacy_sse", "validation_error",
                "Invalid SSE Last-Event-ID"));
        auto subscription = std::unique_ptr<LegacySseSubscription>(
            new LegacySseSubscription(std::make_unique<LegacySseSubscription::State>(
                config, last_event_id)));
        try
        {
            auto* state = subscription->state_.get();
            state->worker = std::thread([state] { state->run(); });
        }
        catch (const std::exception& ex)
        {
            return ResultType::failure(failure("open_legacy_sse", "system_error", ex.what()));
        }
        std::unique_lock lock(subscription->state_->mutex);
        const auto ready = subscription->state_->condition.wait_for(lock,
            std::chrono::milliseconds(config.timeout_ms), [&] {
                return !subscription->state_->post_endpoint.empty()
                    || subscription->state_->done || subscription->state_->error.has_value();
            });
        if (ready && !subscription->state_->post_endpoint.empty()
            && !subscription->state_->error && !subscription->state_->done)
            return ResultType::success(std::move(subscription));
        const Error cause = subscription->state_->error.value_or(failure(
            "open_legacy_sse", ready ? "transport_closed" : "timeout",
            ready ? "SSE GET ended before endpoint became usable"
                  : "Timed out waiting for SSE endpoint event"));
        lock.unlock();
        subscription->cancel();
        return ResultType::failure(cause);
    }

    Result<std::unique_ptr<LegacySseSubscription>> open_streamable_sse(
        const ServerConfig& config, const std::string& session_id,
        const std::string& last_event_id)
    {
        using ResultType = Result<std::unique_ptr<LegacySseSubscription>>;
        if (config.protocol_version != "2025-11-25" || config.timeout_ms == 0)
            return ResultType::failure(failure("open_streamable_sse", "validation_error",
                "Streamable HTTP GET subscription requires explicit version 2025-11-25"));
        const auto verified = same_origin_endpoint(config.url, config.url);
        if (!verified) return ResultType::failure(std::move(*verified.error));
        if (session_id.size() > 8192 || session_id.find_first_of("\r\n") != std::string::npos
            || session_id.find('\0') != std::string::npos
            || last_event_id.size() > 8192
            || last_event_id.find_first_of("\r\n") != std::string::npos
            || last_event_id.find('\0') != std::string::npos)
            return ResultType::failure(failure("open_streamable_sse", "validation_error",
                "Invalid Streamable HTTP session ID or Last-Event-ID"));
        auto subscription = std::unique_ptr<LegacySseSubscription>(
            new LegacySseSubscription(std::make_unique<LegacySseSubscription::State>(
                config, last_event_id, LegacySseSubscription::State::Mode::streamable,
                session_id)));
        try
        {
            auto* state = subscription->state_.get();
            state->worker = std::thread([state] { state->run(); });
        }
        catch (const std::exception& ex)
        {
            return ResultType::failure(failure("open_streamable_sse", "system_error", ex.what()));
        }
        std::unique_lock lock(subscription->state_->mutex);
        const bool ready = subscription->state_->condition.wait_for(lock,
            std::chrono::milliseconds(config.timeout_ms), [&] {
                return subscription->state_->headers_ready || subscription->state_->done
                    || subscription->state_->error.has_value();
            });
        if (ready && subscription->state_->headers_ready
            && !subscription->state_->error && !subscription->state_->done)
            return ResultType::success(std::move(subscription));
        const Error cause = subscription->state_->error.value_or(failure(
            "open_streamable_sse", ready ? "transport_closed" : "timeout",
            ready ? "Streamable SSE connection closed during opening"
                  : "Timed out waiting for Streamable HTTP SSE headers"));
        lock.unlock();
        subscription->cancel();
        return ResultType::failure(cause);
    }

    Result<void> post_legacy_sse(const ServerConfig& config,
        const std::string& endpoint_url, const nlohmann::json& message)
    {
        if (!legacy_version(config))
            return Result<void>::failure(failure("post_legacy_sse", "validation_error",
                "Explicit MCP protocol version 2024-11-05 required"));
        const auto verified = same_origin_endpoint(config.url, endpoint_url);
        if (!verified) return Result<void>::failure(std::move(*verified.error));
        CurlHandle curl;
        if (!curl.value)
            return Result<void>::failure(failure("curl_easy_init", "system_error",
                "Unable to create legacy SSE HTTP client"));
        CurlHeaders headers;
        const auto prepared = add_legacy_headers(headers, config, true, {});
        if (!prepared) return Result<void>::failure(std::move(*prepared.error));
        WireBuffer wire;
        char error_buffer[CURL_ERROR_SIZE]{};
        const auto body = message.dump(-1, ' ', false,
            nlohmann::json::error_handler_t::replace);
        curl_easy_setopt(curl.value, CURLOPT_ERRORBUFFER, error_buffer);
        curl_easy_setopt(curl.value, CURLOPT_URL, verified.value->c_str());
        curl_easy_setopt(curl.value, CURLOPT_POST, 1L);
        curl_easy_setopt(curl.value, CURLOPT_POSTFIELDS, body.data());
        curl_easy_setopt(curl.value, CURLOPT_POSTFIELDSIZE_LARGE,
            static_cast<curl_off_t>(body.size()));
        curl_easy_setopt(curl.value, CURLOPT_HTTPHEADER, headers.value);
        curl_easy_setopt(curl.value, CURLOPT_TIMEOUT_MS, static_cast<long>(config.timeout_ms));
        curl_easy_setopt(curl.value, CURLOPT_NOSIGNAL, 1L);
        curl_easy_setopt(curl.value, CURLOPT_FOLLOWLOCATION, 0L);
        curl_easy_setopt(curl.value, CURLOPT_PROTOCOLS_STR, "http,https");
        curl_easy_setopt(curl.value, CURLOPT_WRITEFUNCTION, on_body);
        curl_easy_setopt(curl.value, CURLOPT_WRITEDATA, &wire);
        curl_easy_setopt(curl.value, CURLOPT_HEADERFUNCTION, on_header);
        curl_easy_setopt(curl.value, CURLOPT_HEADERDATA, &wire);
        const auto code = curl_easy_perform(curl.value);
        if (code != CURLE_OK)
            return Result<void>::failure(failure("post_legacy_sse",
                wire.overflow ? "protocol_error" : "system_error",
                wire.overflow ? "SSE POST response exceeds 8 MiB" : curl_easy_strerror(code),
                {{{"api", "curl_easy_perform"}, {"category", "curl"},
                    {"code", static_cast<int>(code)}, {"url", *verified.value},
                    {"status_line", wire.status_line}, {"detail", error_buffer}}}));
        long status = 0;
        curl_easy_getinfo(curl.value, CURLINFO_RESPONSE_CODE, &status);
        if (status < 200 || status >= 300)
            return Result<void>::failure(failure("post_legacy_sse", "http_error",
                "Legacy SSE JSON-RPC POST failed",
                {{{"status_code", status}, {"url", *verified.value},
                    {"status_line", wire.status_line}, {"body", wire.body}}}));
        return Result<void>::success();
    }
}
