#include <mcp_client>
#include "http_exchange.h"
#include "stdio_channel.h"
#include "read_toml.h"
#include <limits>
#include <string_view>
#include <map>
#include <deque>
#include <set>
#include <string>
namespace mcp_client
{
namespace
{
Error failure(const std::string& operation, const std::string& type, const std::string& message,
              nlohmann::json::array_t data = {})
{
    return {"mcp_client", operation, type, message, std::move(data), {}};
}
Error wrap(const std::string& operation, const std::string& id, Error original)
{
    return {"mcp_client",          operation,
            "dependency_error",    "MCP transport operation failed",
            {{{"server_id", id}}}, {std::move(original)}};
}
bool valid_message(const nlohmann::json& message)
{
    if (!message.is_object() || !message.contains("jsonrpc") || !message["jsonrpc"].is_string() ||
        message["jsonrpc"] != "2.0")
        return false;
    if (message.contains("method"))
    {
        if (!message["method"].is_string() || message["method"].get<std::string>().empty())
            return false;
        if (message.contains("result") || message.contains("error"))
            return false;
    }
    else if (!(message.contains("result") != message.contains("error")))
        return false;
    if (message.contains("id") && !(message["id"].is_string() || message["id"].is_number_integer()))
        return false;
    if (!message.contains("method") && !message.contains("id"))
        return false;
    return true;
}
} // namespace
struct Connection::State
{
    ServerConfig config;
    std::unique_ptr<detail::StdioChannel> stdio;
    std::unique_ptr<detail::LegacySseSubscription> legacy_sse;
    std::unique_ptr<detail::LegacySseSubscription> http_subscription;
    std::deque<nlohmann::json> incoming;
    std::set<std::string> pending;
    std::string legacy_session_id;
    bool initialized = false;
};
Connection::Connection() = default;
Connection::~Connection() { (void)disconnect(); }
Connection::Connection(Connection&&) noexcept = default;
Connection& Connection::operator=(Connection&&) noexcept = default;
Result<void> Connection::connect(const ServerConfig& config)
{
    if (state_)
        return Result<void>::failure(failure("connect", "state_error", "Connection is already open"));
    if (config.server_id.empty() || config.server_id.size() > 160 || config.timeout_ms == 0)
        return Result<void>::failure(
            failure("connect", "validation_error", "Missing server_id or timeout_ms"));
    if (config.protocol_version != "2024-11-05" && config.protocol_version != "2025-11-25" &&
        config.protocol_version != "2026-07-28")
        return Result<void>::failure(
            failure("connect", "validation_error", "Unsupported MCP protocol version"));
    // A directly constructed ServerConfig must not be able to claim a
    // tunnel identity while silently targeting a different URL. Reuse the
    // parser's strict URL/ID normalization instead of duplicating policy.
    if (!config.tunnel_id.empty() || !config.hosted_tunnel_base_url.empty() ||
        !config.tunnel_url_template.empty())
    {
        if (config.transport != Transport::streamable_http)
            return Result<void>::failure(
                failure("connect", "validation_error", "Hosted MCP tunnel must use Streamable HTTP"));
        nlohmann::json entry = {
            {"type", "http"}, {"tunnel_id", config.tunnel_id}, {"protocol_version", config.protocol_version}};
        if (!config.tunnel_url_template.empty())
            entry["tunnel_url_template"] = config.tunnel_url_template;
        if (!config.hosted_tunnel_base_url.empty())
            entry["hosted_tunnel_base_url"] = config.hosted_tunnel_base_url;
        const auto normalized = parse_server_config(config.server_id, entry);
        if (!normalized || normalized.value->url != config.url)
            return Result<void>::failure(failure("connect", "validation_error",
                                                 "Invalid or inconsistent hosted MCP tunnel configuration"));
    }
    auto state = std::make_unique<State>();
    state->config = config;
    if (config.transport == Transport::stdio)
    {
        if (config.command.empty())
            return Result<void>::failure(
                failure("connect", "validation_error", "stdio command must not be empty"));
        auto started = detail::StdioChannel::start(config);
        if (!started)
            return Result<void>::failure(wrap("connect", config.server_id, std::move(*started.error)));
        state->stdio = std::move(*started.value);
    }
    else if (config.transport == Transport::streamable_http)
    {
        if (config.protocol_version == "2024-11-05")
            return Result<void>::failure(failure("connect", "validation_error",
                                                 "Legacy 2024 HTTP+SSE must use explicit sse transport"));
        if (!(config.url.starts_with("http://") || config.url.starts_with("https://")))
            return Result<void>::failure(failure("connect", "validation_error", "Invalid MCP HTTP URL"));
        // No unsolicited network request or implicit lifecycle handshake.
    }
    else if (config.transport == Transport::legacy_sse)
    {
        if (config.protocol_version != "2024-11-05")
            return Result<void>::failure(
                failure("connect", "validation_error", "Legacy SSE requires protocol_version 2024-11-05"));
        auto opened = detail::open_legacy_sse(config);
        if (!opened)
            return Result<void>::failure(wrap("connect", config.server_id, std::move(*opened.error)));
        state->legacy_sse = std::move(*opened.value);
    }
    else
        return Result<void>::failure(failure("connect", "validation_error", "Unrecognized MCP transport"));
    state_ = std::move(state);
    return Result<void>::success();
}
Result<void> Connection::connect_from_toml(const std::filesystem::path& path, const std::string& server_id)
{
    if (state_)
        return Result<void>::failure(
            failure("connect_from_toml", "state_error", "Connection is already open"));
    if (server_id.empty())
        return Result<void>::failure(
            failure("connect_from_toml", "validation_error", "server_id must not be empty"));
    auto configs = load_server_configs(path);
    if (!configs)
        return Result<void>::failure({"mcp_client",
                                      "connect_from_toml",
                                      "dependency_error",
                                      "Unable to load MCP server configuration",
                                      {{{"path", path.string()}, {"server_id", server_id}}},
                                      {std::move(*configs.error)}});
    const auto found = configs.value->find(server_id);
    if (found == configs.value->end())
        return Result<void>::failure(failure("connect_from_toml", "validation_error",
                                             "MCP server is not declared in TOML",
                                             {{{"path", path.string()}, {"server_id", server_id}}}));
    auto opened = connect(found->second);
    if (!opened)
        return Result<void>::failure({"mcp_client",
                                      "connect_from_toml",
                                      "dependency_error",
                                      "Unable to open configured MCP server",
                                      {{{"path", path.string()}, {"server_id", server_id}}},
                                      {std::move(*opened.error)}});
    return Result<void>::success();
}
Result<nlohmann::json> Connection::initialize(const nlohmann::json& request_id,
                                              const std::string& client_name,
                                              const std::string& client_version)
{
    const auto fail = [](std::string type, std::string message, nlohmann::json::array_t data = {})
    {
        return Result<nlohmann::json>::failure(
            {"mcp_client", "initialize", std::move(type), std::move(message), std::move(data), {}});
    };
    if (!state_)
        return fail("state_error", "Connection is not open");
    if (state_->initialized)
        return fail("state_error", "MCP connection is already initialized");
    if (!(request_id.is_string() || request_id.is_number_integer()) || client_name.empty() ||
        client_version.empty())
        return fail("validation_error", "Invalid MCP request ID or client metadata");
    if (state_->config.protocol_version != "2025-11-25" && state_->config.protocol_version != "2024-11-05")
        return fail("unsupported_operation",
                    "The legacy initialize handshake requires MCP 2024-11-05 or 2025-11-25");
    auto sent = send({{"jsonrpc", "2.0"},
                      {"id", request_id},
                      {"method", "initialize"},
                      {"params",
                       {{"protocolVersion", state_->config.protocol_version},
                        {"capabilities", nlohmann::json::object()},
                        {"clientInfo", {{"name", client_name}, {"version", client_version}}}}}});
    if (!sent)
        return Result<nlohmann::json>::failure({"mcp_client",
                                                "initialize",
                                                "dependency_error",
                                                "MCP initialization request failed",
                                                {{{"server_id", state_->config.server_id}}},
                                                {std::move(*sent.error)}});
    std::deque<nlohmann::json> deferred;
    const auto restore = [&]()
    {
        state_->incoming.insert(state_->incoming.begin(), std::make_move_iterator(deferred.begin()),
                                std::make_move_iterator(deferred.end()));
        deferred.clear();
    };
    nlohmann::json response;
    for (;;)
    {
        auto received = receive();
        if (!received)
        {
            restore();
            return Result<nlohmann::json>::failure({"mcp_client",
                                                    "initialize",
                                                    "dependency_error",
                                                    "MCP initialization response failed",
                                                    {{{"server_id", state_->config.server_id}}},
                                                    {std::move(*received.error)}});
        }
        if (received.value->contains("method"))
        {
            deferred.push_back(std::move(*received.value));
            continue;
        }
        response = std::move(*received.value);
        break;
    }
    restore();
    if (!response.contains("id") || response["id"] != request_id)
        return fail("protocol_error", "Unexpected MCP initialization response ID",
                    {{{"server_id", state_->config.server_id}, {"response", response}}});
    if (response.contains("error"))
        return fail("protocol_error", "MCP server rejected initialization",
                    {{{"server_id", state_->config.server_id}, {"response", response}}});
    if (!response.contains("result") || !response["result"].is_object() ||
        !response["result"].contains("protocolVersion") ||
        !response["result"]["protocolVersion"].is_string() || !response["result"].contains("capabilities") ||
        !response["result"]["capabilities"].is_object() || !response["result"].contains("serverInfo") ||
        !response["result"]["serverInfo"].is_object())
        return fail("protocol_error", "Malformed MCP initialization response",
                    {{{"server_id", state_->config.server_id}, {"response", response}}});
    if (response["result"]["protocolVersion"] != state_->config.protocol_version)
        return fail("protocol_error", "MCP server negotiated a different protocol version",
                    {{{"server_id", state_->config.server_id},
                      {"requested_version", state_->config.protocol_version},
                      {"response", response}}});
    auto acknowledged = send({{"jsonrpc", "2.0"}, {"method", "notifications/initialized"}});
    if (!acknowledged)
        return Result<nlohmann::json>::failure({"mcp_client",
                                                "initialize",
                                                "dependency_error",
                                                "Unable to acknowledge MCP initialization",
                                                {{{"server_id", state_->config.server_id}}},
                                                {std::move(*acknowledged.error)}});
    state_->initialized = true;
    return Result<nlohmann::json>::success(std::move(response["result"]));
}
bool Connection::initialized() const noexcept { return state_ && state_->initialized; }
Result<nlohmann::json> Connection::discover(const nlohmann::json& request_id, const std::string& client_name,
                                            const std::string& client_version)
{
    const auto fail = [](std::string type, std::string message, nlohmann::json::array_t data = {})
    {
        return Result<nlohmann::json>::failure(
            {"mcp_client", "discover", std::move(type), std::move(message), std::move(data), {}});
    };
    if (!state_)
        return fail("state_error", "Connection is not open");
    if (state_->initialized)
        return fail("state_error", "MCP connection was already established");
    if (!(request_id.is_string() || request_id.is_number_integer()) || client_name.empty() ||
        client_version.empty())
        return fail("validation_error", "Invalid MCP request ID or client metadata");
    if (state_->config.protocol_version != "2026-07-28")
        return fail("unsupported_operation",
                    "server/discover requires the explicitly configured 2026-07-28 protocol");
    auto sent = send(
        {{"jsonrpc", "2.0"},
         {"id", request_id},
         {"method", "server/discover"},
         {"params",
          {{"_meta",
            {{"io.modelcontextprotocol/protocolVersion", state_->config.protocol_version},
             {"io.modelcontextprotocol/clientInfo", {{"name", client_name}, {"version", client_version}}},
             {"io.modelcontextprotocol/clientCapabilities", nlohmann::json::object()}}}}}});
    if (!sent)
        return Result<nlohmann::json>::failure({"mcp_client",
                                                "discover",
                                                "dependency_error",
                                                "MCP discovery request failed",
                                                {{{"server_id", state_->config.server_id}}},
                                                {std::move(*sent.error)}});
    std::deque<nlohmann::json> deferred;
    const auto restore = [&]()
    {
        state_->incoming.insert(state_->incoming.begin(), std::make_move_iterator(deferred.begin()),
                                std::make_move_iterator(deferred.end()));
        deferred.clear();
    };
    nlohmann::json response;
    for (;;)
    {
        auto received = receive();
        if (!received)
        {
            restore();
            return Result<nlohmann::json>::failure({"mcp_client",
                                                    "discover",
                                                    "dependency_error",
                                                    "MCP discovery response failed",
                                                    {{{"server_id", state_->config.server_id}}},
                                                    {std::move(*received.error)}});
        }
        if (received.value->contains("method"))
        {
            deferred.push_back(std::move(*received.value));
            continue;
        }
        response = std::move(*received.value);
        break;
    }
    restore();
    if (!response.contains("id") || response["id"] != request_id)
        return fail("protocol_error", "Unexpected MCP discovery response ID",
                    {{{"server_id", state_->config.server_id}, {"response", response}}});
    if (response.contains("error"))
        return fail("protocol_error", "MCP server rejected discovery",
                    {{{"server_id", state_->config.server_id}, {"response", response}}});
    if (!response.contains("result") || !response["result"].is_object() ||
        !response["result"].contains("resultType") || response["result"]["resultType"] != "complete" ||
        !response["result"].contains("supportedVersions") ||
        !response["result"]["supportedVersions"].is_array() || !response["result"].contains("capabilities") ||
        !response["result"]["capabilities"].is_object())
        return fail("protocol_error", "Malformed MCP server/discover response",
                    {{{"server_id", state_->config.server_id}, {"response", response}}});
    bool supported = false;
    for (const auto& version : response["result"]["supportedVersions"])
        if (version.is_string() && version == state_->config.protocol_version)
            supported = true;
    if (!supported)
        return fail("protocol_error", "MCP server does not support the configured protocol version",
                    {{{"server_id", state_->config.server_id},
                      {"requested_version", state_->config.protocol_version},
                      {"response", response}}});
    state_->initialized = true;
    return Result<nlohmann::json>::success(std::move(response["result"]));
}
Result<void> Connection::send(const nlohmann::json& message)
{
    if (!state_)
        return Result<void>::failure(failure("send", "state_error", "Connection is not open"));
    if (!valid_message(message))
        return Result<void>::failure(failure("send", "validation_error", "Invalid JSON-RPC 2.0 message"));
    const bool request = message.contains("method") && message.contains("id");
    const auto key = request ? message["id"].dump() : std::string{};
    if (request && state_->pending.contains(key))
        return Result<void>::failure(failure(
            "send", "state_error", "Duplicate outstanding JSON-RPC request ID", {{{"id", message["id"]}}}));
    if (state_->stdio)
    {
        const auto result = state_->stdio->write_line(message.dump());
        if (!result)
            return Result<void>::failure(wrap("send", state_->config.server_id, std::move(*result.error)));
    }
    else if (state_->legacy_sse)
    {
        const auto result = detail::post_legacy_sse(state_->config, state_->legacy_sse->endpoint(), message,
                                                    !state_->initialized);
        if (!result)
            return Result<void>::failure(wrap("send", state_->config.server_id, std::move(*result.error)));
    }
    else
    {
        auto result =
            detail::post_http(state_->config, state_->legacy_session_id, message, !state_->initialized);
        if (!result)
            return Result<void>::failure(wrap("send", state_->config.server_id, std::move(*result.error)));
        if (!result.value->session_id.empty() && state_->config.protocol_version == "2025-11-25")
            state_->legacy_session_id = std::move(result.value->session_id);
        for (auto& item : result.value->messages)
            state_->incoming.push_back(std::move(item));
    }
    if (request)
        state_->pending.insert(key);
    return Result<void>::success();
}
Result<nlohmann::json> Connection::receive()
{
    if (!state_)
        return Result<nlohmann::json>::failure(failure("receive", "state_error", "Connection is not open"));
    nlohmann::json message;
    if (!state_->incoming.empty())
    {
        message = std::move(state_->incoming.front());
        state_->incoming.pop_front();
    }
    else if (state_->stdio)
    {
        auto line = state_->stdio->read_line(state_->initialized ? 0 : state_->config.timeout_ms);
        if (!line)
            return Result<nlohmann::json>::failure(
                wrap("receive", state_->config.server_id, std::move(*line.error)));
        try
        {
            message = nlohmann::json::parse(*line.value);
        }
        catch (const std::exception& ex)
        {
            return Result<nlohmann::json>::failure(
                failure("receive", "protocol_error", ex.what(),
                        {{{"server_id", state_->config.server_id}, {"raw", *line.value}}}));
        }
    }
    else if (state_->legacy_sse)
    {
        auto event = state_->legacy_sse->receive(state_->initialized ? 0 : state_->config.timeout_ms);
        if (!event)
            return Result<nlohmann::json>::failure(
                wrap("receive", state_->config.server_id, std::move(*event.error)));
        message = std::move(*event.value);
    }
    else if (state_->http_subscription)
    {
        auto event = state_->http_subscription->receive(state_->initialized ? 0 : state_->config.timeout_ms);
        if (!event)
            return Result<nlohmann::json>::failure(
                wrap("receive", state_->config.server_id, std::move(*event.error)));
        message = std::move(*event.value);
    }
    else
    {
        return Result<nlohmann::json>::failure(
            failure("receive", "state_error", "No pending HTTP response messages"));
    }
    if (!valid_message(message))
        return Result<nlohmann::json>::failure(
            failure("receive", "protocol_error", "Invalid JSON-RPC 2.0 message received",
                    {{{"server_id", state_->config.server_id}, {"response", message}}}));
    if (message.contains("id") && !message.contains("method"))
    {
        const auto key = message["id"].dump();
        if (!state_->pending.erase(key))
            return Result<nlohmann::json>::failure(failure(
                "receive", "protocol_error", "Unmatched JSON-RPC response ID",
                {{{"id", message["id"]}, {"server_id", state_->config.server_id}, {"response", message}}}));
    }
    return Result<nlohmann::json>::success(std::move(message));
}
Result<void> Connection::subscribe_http_notifications(const std::string& last_event_id)
{
    if (!state_ || !state_->initialized)
        return Result<void>::failure(failure("subscribe_http_notifications", "state_error",
                                             "MCP connection must be ready before subscribing"));
    if (state_->config.transport != Transport::streamable_http ||
        state_->config.protocol_version != "2025-11-25")
        return Result<void>::failure(failure("subscribe_http_notifications", "unsupported_operation",
                                             "Standalone GET is only supported for HTTP MCP 2025-11-25"));
    if (state_->http_subscription)
        return Result<void>::failure(failure("subscribe_http_notifications", "state_error",
                                             "MCP HTTP notification stream is already subscribed"));
    auto subscription = detail::open_streamable_sse(state_->config, state_->legacy_session_id, last_event_id);
    if (!subscription)
        return Result<void>::failure(
            wrap("subscribe_http_notifications", state_->config.server_id, std::move(*subscription.error)));
    state_->http_subscription = std::move(*subscription.value);
    return Result<void>::success();
}
Result<void> Connection::unsubscribe_http_notifications()
{
    if (!state_)
        return Result<void>::failure(
            failure("unsubscribe_http_notifications", "state_error", "Connection is not open"));
    if (state_->http_subscription)
    {
        state_->http_subscription->cancel();
        state_->http_subscription.reset();
    }
    return Result<void>::success();
}

std::string Connection::subscription_last_event_id() const
{
    if (!state_)
        return {};
    if (state_->legacy_sse)
        return state_->legacy_sse->last_event_id();
    if (state_->http_subscription)
        return state_->http_subscription->last_event_id();
    return {};
}

Result<nlohmann::json> Connection::request_with_mrtr(const nlohmann::json& request,
                                                     const MrtrInputHandler& answer_input,
                                                     const MrtrIdFactory& next_request_id,
                                                     std::uint32_t max_rounds)
{
    const auto fail = [](std::string type, std::string message, nlohmann::json::array_t data = {})
    {
        return Result<nlohmann::json>::failure(
            {"mcp_client", "request_with_mrtr", std::move(type), std::move(message), std::move(data), {}});
    };
    if (!state_ || !state_->initialized)
        return fail("state_error", "MCP connection must be ready before MRTR");
    if (state_->config.protocol_version != "2026-07-28")
        return fail("unsupported_operation", "MRTR requires MCP 2026-07-28");
    if (!valid_message(request) || !request.contains("method") || !request.contains("id") ||
        request.value("method", std::string{}) == "server/discover" ||
        (request.contains("params") && !request["params"].is_object()) || max_rounds == 0)
        return fail("validation_error",
                    "MRTR requires a client JSON-RPC request, object params and positive round limit");

    auto original = request;
    if (!original.contains("params"))
        original["params"] = nlohmann::json::object();
    auto& params = original["params"];
    if (!params.contains("_meta"))
        params["_meta"] = nlohmann::json::object();
    if (!params["_meta"].is_object())
        return fail("validation_error", "MCP request _meta must be an object");
    const auto key = "io.modelcontextprotocol/protocolVersion";
    if (params["_meta"].contains(key) && params["_meta"][key] != state_->config.protocol_version)
        return fail("validation_error", "MCP request protocol metadata disagrees with configured version");
    params["_meta"][key] = state_->config.protocol_version;
    // Do not leak responses or state from a previous invocation into this
    // one; MRTR responses are scoped to each request/round.
    if (params.contains("inputResponses") || params.contains("requestState"))
        return fail("validation_error", "Initial MRTR request must not contain retry state");
    auto attempt = original;
    std::set<std::string> used_ids{attempt["id"].dump()};
    for (std::uint32_t round = 0; round < max_rounds; ++round)
    {
        const auto sent = send(attempt);
        if (!sent)
            return Result<nlohmann::json>::failure({"mcp_client",
                                                    "request_with_mrtr",
                                                    "dependency_error",
                                                    "Unable to send MCP MRTR request",
                                                    {{{"round", round}}},
                                                    {std::move(*sent.error)}});

        std::deque<nlohmann::json> deferred;
        const auto restore = [&]()
        {
            state_->incoming.insert(state_->incoming.begin(), std::make_move_iterator(deferred.begin()),
                                    std::make_move_iterator(deferred.end()));
        };
        nlohmann::json response;
        for (;;)
        {
            auto received = receive();
            if (!received)
            {
                restore();
                return Result<nlohmann::json>::failure({"mcp_client",
                                                        "request_with_mrtr",
                                                        "dependency_error",
                                                        "Unable to receive MCP MRTR response",
                                                        {{{"round", round}}},
                                                        {std::move(*received.error)}});
            }
            if (received.value->contains("method"))
            {
                deferred.push_back(std::move(*received.value));
                continue;
            }
            response = std::move(*received.value);
            break;
        }
        restore();
        if (response.value("id", nlohmann::json()) != attempt["id"])
            return fail("protocol_error", "MRTR response ID does not match request");
        if (response.contains("error"))
            return Result<nlohmann::json>::success(std::move(response));
        if (!response.contains("result") || !response["result"].is_object())
            return fail("protocol_error", "MRTR result must be an object");
        const auto& result = response["result"];
        if (!result.contains("resultType") || !result["resultType"].is_string())
            return fail("protocol_error", "Modern MCP result requires resultType");
        if (result["resultType"] == "complete")
            return Result<nlohmann::json>::success(std::move(response));
        if (result["resultType"] != "input_required")
            return fail("protocol_error", "Unknown MCP resultType");
        if (round + 1 >= max_rounds)
            return fail("resource_limit", "MRTR exceeded maximum round count",
                        {{{"max_rounds", max_rounds}}});
        if (!next_request_id)
            return fail("state_error", "MRTR retry requires an explicit next-request-ID factory");
        if (result.contains("requestState") && !result["requestState"].is_string())
            return fail("protocol_error", "MRTR requestState must be an opaque string");
        if (result.contains("inputRequests") && !result["inputRequests"].is_object())
            return fail("protocol_error", "MRTR inputRequests must be a keyed object");
        if (!result.contains("requestState") &&
            (!result.contains("inputRequests") || result["inputRequests"].empty()))
            return fail("protocol_error", "MRTR input_required contains no input or request state");

        nlohmann::json input_responses = nlohmann::json::object();
        if (result.contains("inputRequests"))
            for (auto it = result["inputRequests"].begin(); it != result["inputRequests"].end(); ++it)
            {
                if (it.key().empty() || !it.value().is_object() || !it.value().contains("method") ||
                    !it.value()["method"].is_string())
                    return fail("protocol_error", "MRTR input request is malformed");
                const auto method = it.value()["method"].get<std::string>();
                if (method != "elicitation/create" && method != "sampling/createMessage" &&
                    method != "roots/list")
                    return fail("unsupported_operation", "Unsupported MRTR input method",
                                {{{"method", method}, {"key", it.key()}}});
                if (!answer_input)
                    return fail("state_error", "MRTR input handler is not configured",
                                {{{"method", method}, {"key", it.key()}}});
                Result<nlohmann::json> answer;
                try
                {
                    answer = answer_input(it.key(), it.value());
                }
                catch (const std::exception& ex)
                {
                    return fail("dependency_error", "MRTR input handler threw an exception",
                                {{{"key", it.key()}, {"message", ex.what()}}});
                }
                if (!answer)
                    return Result<nlohmann::json>::failure({"mcp_client",
                                                            "request_with_mrtr",
                                                            "dependency_error",
                                                            "MRTR input handler rejected a requested input",
                                                            {{{"key", it.key()}, {"method", method}}},
                                                            {std::move(*answer.error)}});
                if (!answer.value->is_object())
                    return fail("validation_error", "MRTR input handler must return a result object",
                                {{{"key", it.key()}}});
                input_responses[it.key()] = std::move(*answer.value);
            }
        nlohmann::json fresh_id;
        try
        {
            fresh_id = next_request_id(attempt["id"], round + 1);
        }
        catch (const std::exception& ex)
        {
            return fail("dependency_error", "MRTR request-ID factory threw an exception",
                        {{{"message", ex.what()}}});
        }
        if (!(fresh_id.is_string() || fresh_id.is_number_integer()) ||
            !used_ids.insert(fresh_id.dump()).second)
            return fail("validation_error", "MRTR retry requires a new unique JSON-RPC ID");
        attempt = original;
        attempt["id"] = std::move(fresh_id);
        if (!input_responses.empty())
            attempt["params"]["inputResponses"] = std::move(input_responses);
        if (result.contains("requestState"))
            attempt["params"]["requestState"] = result["requestState"];
    }
    return fail("resource_limit", "MRTR exceeded maximum round count");
}

Result<void> Connection::disconnect()
{
    if (!state_)
        return Result<void>::success();
    auto state = std::move(state_);
    if (state->stdio)
    {
        auto result = state->stdio->stop();
        if (!result)
            return Result<void>::failure(
                wrap("disconnect", state->config.server_id, std::move(*result.error)));
    }
    if (state->legacy_sse)
        state->legacy_sse->cancel();
    if (state->http_subscription)
        state->http_subscription->cancel();
    return Result<void>::success();
}
bool Connection::connected() const noexcept { return state_ != nullptr; }
std::string Connection::server_id() const { return state_ ? state_->config.server_id : std::string{}; }
} // namespace mcp_client

namespace
{
    bool lowercase_alphanumeric(std::string_view value)
    {
        for (const auto character : value)
            if (!((character >= 'a' && character <= 'z')
                || (character >= '0' && character <= '9')))
                return false;
        return true;
    }

    bool valid_tunnel_id(std::string_view id)
    {
        constexpr std::string_view prefix = "tunnel_";
        if (!id.starts_with(prefix)) return false;
        id.remove_prefix(prefix.size());
        if (id.size() == 32) return lowercase_alphanumeric(id);
        return id.size() == 37 && id[4] == '_'
            && lowercase_alphanumeric(id.substr(0, 4))
            && lowercase_alphanumeric(id.substr(5));
    }

    bool valid_generic_tunnel_id(std::string_view id)
    {
        if (id.empty() || id.size() > 160 || id == "." || id == "..") return false;
        if (!((id.front() >= 'a' && id.front() <= 'z')
            || (id.front() >= 'A' && id.front() <= 'Z')
            || (id.front() >= '0' && id.front() <= '9'))) return false;
        for (const auto c : id)
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.'))
                return false;
        return true;
    }

    bool valid_hosted_base_url(std::string_view base)
    {
        // The MCP connector-facing base is explicitly supplied by the caller.
        // It is an HTTPS URL, never the tunnel-client control-plane address.
        constexpr std::string_view scheme = "https://";
        if (!base.starts_with(scheme)) return false;
        base.remove_prefix(scheme.size());
        const auto authority_end = base.find('/');
        const auto authority = base.substr(0, authority_end);
        if (authority.empty()) return false;
        for (const auto character : base)
            if (static_cast<unsigned char>(character) <= 0x20 || character == 0x7f
                || character == '?' || character == '#' || character == '@'
                || character == '\\')
                return false;
        // Permit an optional HTTPS port (and bracketed IPv6) on rollouts
        // served through a proxy, while disallowing user-info and URL tricks.
        std::string_view hostname;
        std::string_view port;
        if (authority.front() == '[')
        {
            const auto bracket = authority.find(']');
            if (bracket == std::string_view::npos || bracket == 1) return false;
            hostname = authority.substr(1, bracket - 1);
            const auto remainder = authority.substr(bracket + 1);
            if (!remainder.empty())
            {
                if (!remainder.starts_with(':')) return false;
                port = remainder.substr(1);
            }
            if (hostname.find(':') == std::string_view::npos) return false;
            for (const auto character : hostname)
                if (!((character >= 'a' && character <= 'f')
                    || (character >= 'A' && character <= 'F')
                    || (character >= '0' && character <= '9')
                    || character == ':' || character == '.'))
                    return false;
        }
        else
        {
            const auto colon = authority.find(':');
            hostname = authority.substr(0, colon);
            if (colon != std::string_view::npos)
                port = authority.substr(colon + 1);
            if (hostname.empty() || hostname.front() == '.' || hostname.back() == '.'
                || hostname.front() == '-' || hostname.back() == '-')
                return false;
            for (const auto character : hostname)
                if (!((character >= 'a' && character <= 'z')
                    || (character >= 'A' && character <= 'Z')
                    || (character >= '0' && character <= '9')
                    || character == '.' || character == '-'))
                    return false;
        }
        if (authority.find(':') != std::string_view::npos && port.empty()
            && authority.back() != ']')
            return false;
        if (!port.empty())
        {
            if (port.size() > 5) return false;
            unsigned value = 0;
            for (const auto character : port)
            {
                if (character < '0' || character > '9') return false;
                value = value * 10 + static_cast<unsigned>(character - '0');
            }
            if (value == 0 || value > 65535) return false;
        }
        // A rollout-specific path prefix is allowed, but cannot traverse paths.
        if (authority_end != std::string_view::npos)
        {
            const auto path = base.substr(authority_end);
            if (path.find('%') != std::string_view::npos) return false;
            std::size_t cursor = 0;
            while (cursor < path.size())
            {
                const auto end = path.find('/', cursor + 1);
                const auto segment = path.substr(cursor + 1,
                    end == std::string_view::npos ? end : end - cursor - 1);
                if (segment == "." || segment == "..") return false;
                if (end == std::string_view::npos) break;
                cursor = end;
            }
        }
        return true;
    }
}

namespace mcp_client
{
    Result<ServerConfig> parse_server_config(
        const std::string& server_id, const nlohmann::json& entry)
    {
        const auto fail = [](std::string message) {
            return Result<ServerConfig>::failure(
                {"mcp_client", "parse_server_config", "validation_error",
                    std::move(message), {}, {}});
        };
        if (server_id.empty() || server_id.size() > 160)
            return fail("server_id must contain 1..160 characters");
        if (!entry.is_object()) return fail("MCP server entry must be an object");
        ServerConfig config;
        config.server_id = server_id;
        if (entry.contains("type") && !entry["type"].is_string())
            return fail("type must be a string");
        if (entry.contains("command") && entry.contains("url"))
            return fail("A server cannot declare both command and url");
        const bool generic_tunnel = entry.contains("tunnel_url_template");
        const bool legacy_tunnel = entry.contains("hosted_tunnel_base_url");
        const bool tunnel = entry.contains("tunnel_id") || generic_tunnel || legacy_tunnel;
        if (generic_tunnel && legacy_tunnel)
            return fail("Specify either tunnel_url_template or legacy hosted_tunnel_base_url");
        if (tunnel && (!entry.contains("tunnel_id")
            || (!generic_tunnel && !legacy_tunnel)))
            return fail("Tunnel requires tunnel_id and an explicit HTTPS endpoint template");
        if (tunnel && (entry.contains("command") || entry.contains("url")))
            return fail("Tunnel cannot declare command or direct url");
        const auto type = entry.value("type", std::string{});
        if (type == "stdio" || (type.empty() && entry.contains("command")))
        {
            config.transport = Transport::stdio;
            if (tunnel) return fail("Tunnel requires http transport");
            if (entry.contains("url")) return fail("stdio cannot declare url");
            if (!entry.contains("command") || !entry["command"].is_string())
                return fail("stdio requires command");
            config.command = entry["command"].get<std::string>();
            if (config.command.empty()) return fail("stdio command must not be empty");
            if (config.command.find('\0') != std::string::npos)
                return fail("stdio command contains NUL");
            if (entry.contains("args"))
            {
                if (!entry["args"].is_array()) return fail("args must be an array");
                for (const auto& arg : entry["args"])
                {
                    if (!arg.is_string()) return fail("args must contain strings only");
                    const auto text = arg.get<std::string>();
                    if (text.find('\0') != std::string::npos)
                        return fail("stdio argument contains NUL");
                    config.args.push_back(text);
                }
            }
            if (entry.contains("cwd"))
            {
                if (!entry["cwd"].is_string()) return fail("cwd must be a string");
                config.cwd = std::filesystem::u8path(entry["cwd"].get<std::string>());
            }
            if (entry.contains("env"))
            {
                if (!entry["env"].is_object()) return fail("env must be an object");
                for (auto it = entry["env"].begin(); it != entry["env"].end(); ++it)
                {
                    if (!it.value().is_string()) return fail("env values must be strings");
                    config.env.emplace(it.key(), it.value().get<std::string>());
                }
            }
        }
        else if (type == "sse" || type == "http" || type == "streamable_http"
            || type == "streamable-http"
            || (type.empty() && (entry.contains("url") || tunnel)))
        {
            config.transport = type == "sse"
                ? Transport::legacy_sse : Transport::streamable_http;
            if (entry.contains("command")) return fail("HTTP/SSE cannot declare command");
            if (type == "sse" && tunnel)
                return fail("Tunnel uses HTTP POST, not legacy SSE transport");
            if (tunnel)
            {
                if (!entry["tunnel_id"].is_string()
                    || (generic_tunnel && !entry["tunnel_url_template"].is_string())
                    || (legacy_tunnel && !entry["hosted_tunnel_base_url"].is_string()))
                    return fail("Tunnel fields must be strings");
                config.tunnel_id = entry["tunnel_id"].get<std::string>();
                if (generic_tunnel)
                {
                    config.tunnel_url_template = entry["tunnel_url_template"].get<std::string>();
                    if (!valid_generic_tunnel_id(config.tunnel_id))
                        return fail("Invalid tunnel_id: use 1..160 safe URL path characters");
                    constexpr std::string_view token = "{tunnel_id}";
                    const auto position = config.tunnel_url_template.find(token);
                    const auto first_path = config.tunnel_url_template.find('/', 8);
                    if (position == std::string::npos
                        || config.tunnel_url_template.find(token, position + token.size()) != std::string::npos
                        || first_path == std::string::npos || position <= first_path
                        || config.tunnel_url_template.find('{', position + token.size()) != std::string::npos
                        || config.tunnel_url_template.find('}') != position + token.size() - 1)
                        return fail("Tunnel URL template requires exactly one {tunnel_id} in the HTTPS path");
                    config.url = config.tunnel_url_template;
                    config.url.replace(position, token.size(), config.tunnel_id);
                    if (!valid_hosted_base_url(config.url))
                        return fail("Tunnel URL template must resolve to a safe HTTPS endpoint");
                }
                else
                {
                    // Keep existing stored OpenAI entries readable; new entries
                    // use explicit provider-independent tunnel_url_template.
                    config.hosted_tunnel_base_url =
                        entry["hosted_tunnel_base_url"].get<std::string>();
                    if (!valid_tunnel_id(config.tunnel_id))
                        return fail("Invalid legacy OpenAI tunnel_id format");
                    if (!valid_hosted_base_url(config.hosted_tunnel_base_url))
                        return fail("hosted_tunnel_base_url must be an explicit HTTPS base URL");
                    auto base = config.hosted_tunnel_base_url;
                    while (base.ends_with('/')) base.pop_back();
                    config.url = base + "/v1/mcp/" + config.tunnel_id;
                }
            }
            else
            {
                if (!entry.contains("url") || !entry["url"].is_string())
                    return fail("HTTP/SSE requires url");
                config.url = entry["url"].get<std::string>();
                if (config.url.find('\0') != std::string::npos)
                    return fail("HTTP/SSE url contains NUL");
                if (!(config.url.starts_with("https://") || config.url.starts_with("http://")))
                    return fail("HTTP/SSE url must use http or https");
            }
            if (entry.contains("headers"))
            {
                if (!entry["headers"].is_object()) return fail("headers must be an object");
                for (auto it = entry["headers"].begin(); it != entry["headers"].end(); ++it)
                {
                    if (!it.value().is_string()) return fail("header values must be strings");
                    config.headers.emplace(it.key(), it.value().get<std::string>());
                }
            }
        }
        else return fail("MCP transport must be stdio, http or explicit sse");

        if (entry.contains("protocol_version"))
        {
            if (!entry["protocol_version"].is_string())
                return fail("protocol_version must be a string");
            config.protocol_version = entry["protocol_version"].get<std::string>();
        }
        if (config.transport == Transport::legacy_sse)
        {
            if (!entry.contains("protocol_version")
                || config.protocol_version != "2024-11-05")
                return fail("Legacy SSE requires explicit protocol_version 2024-11-05");
        }
        else if (config.protocol_version != "2025-11-25"
            && config.protocol_version != "2026-07-28")
            return fail("Unsupported protocol_version for stdio/HTTP transport");
        if (entry.contains("timeout_ms"))
        {
            if (!entry["timeout_ms"].is_number_unsigned()
                && !entry["timeout_ms"].is_number_integer())
                return fail("timeout_ms must be a positive integer");
            if (entry["timeout_ms"] < 1
                || entry["timeout_ms"] > std::numeric_limits<std::int32_t>::max())
                return fail("timeout_ms must fit a positive 32-bit integer");
            config.timeout_ms = entry["timeout_ms"].get<std::uint32_t>();
        }
        return Result<ServerConfig>::success(std::move(config));
    }
}

namespace mcp_client
{
    Result<std::map<std::string, ServerConfig>> load_server_configs(
        const std::filesystem::path& path)
    {
        auto loaded = detail::read_toml(path);
        if (!loaded)
            return Result<std::map<std::string, ServerConfig>>::failure(
                {"mcp_client", "load_server_configs", "dependency_error",
                    "Unable to read MCP TOML configuration",
                    {{{"path", path.string()}}}, {std::move(*loaded.error)}});
        if (!loaded.value->is_object() || !loaded.value->contains("mcpServers")
            || !(*loaded.value)["mcpServers"].is_object())
            return Result<std::map<std::string, ServerConfig>>::failure(
                {"mcp_client", "load_server_configs", "validation_error",
                    "MCP TOML requires an [mcpServers] table",
                    {{{"path", path.string()}, {"field", "mcpServers"}}}, {}});
        std::map<std::string, ServerConfig> servers;
        const auto& entries = (*loaded.value)["mcpServers"];
        for (auto it = entries.begin(); it != entries.end(); ++it)
        {
            auto config = parse_server_config(it.key(), it.value());
            if (!config)
                return Result<std::map<std::string, ServerConfig>>::failure(
                    {"mcp_client", "load_server_configs", "dependency_error",
                        "Invalid MCP server configuration",
                        {{{"path", path.string()}, {"server_id", it.key()}}},
                        {std::move(*config.error)}});
            servers.emplace(it.key(), std::move(*config.value));
        }
        return Result<std::map<std::string, ServerConfig>>::success(std::move(servers));
    }
}
