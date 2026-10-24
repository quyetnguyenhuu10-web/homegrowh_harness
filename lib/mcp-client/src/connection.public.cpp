#include <mcp_client>

#include "http_exchange.h"
#include "stdio_channel.h"

#include <deque>
#include <set>
#include <string>

namespace mcp_client
{
    namespace
    {
        Error failure(const std::string& operation, const std::string& type,
            const std::string& message, nlohmann::json::array_t data = {})
        {
            return {"mcp_client", operation, type, message, std::move(data), {}};
        }
        Error wrap(const std::string& operation, const std::string& id, Error original)
        {
            return {"mcp_client", operation, "dependency_error",
                "MCP transport operation failed", {{{"server_id", id}}},
                {std::move(original)}};
        }
        bool valid_message(const nlohmann::json& message)
        {
            if (!message.is_object() || !message.contains("jsonrpc")
                || !message["jsonrpc"].is_string() || message["jsonrpc"] != "2.0")
                return false;
            if (message.contains("method"))
            {
                if (!message["method"].is_string() || message["method"].get<std::string>().empty())
                    return false;
                if (message.contains("result") || message.contains("error")) return false;
            }
            else if (!(message.contains("result") != message.contains("error")))
                return false;
            if (message.contains("id")
                && !(message["id"].is_string() || message["id"].is_number_integer()))
                return false;
            if (!message.contains("method") && !message.contains("id"))
                return false;
            return true;
        }
    }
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
        if (state_) return Result<void>::failure(
            failure("connect", "state_error", "Connection is already open"));
        if (config.server_id.empty() || config.server_id.size() > 160
            || config.timeout_ms == 0)
            return Result<void>::failure(
                failure("connect", "validation_error", "Missing server_id or timeout_ms"));
        if (config.protocol_version != "2024-11-05"
            && config.protocol_version != "2025-11-25"
            && config.protocol_version != "2026-07-28")
            return Result<void>::failure(
                failure("connect", "validation_error", "Unsupported MCP protocol version"));
        // A directly constructed ServerConfig must not be able to claim a
        // tunnel identity while silently targeting a different URL. Reuse the
        // parser's strict URL/ID normalization instead of duplicating policy.
        if (!config.tunnel_id.empty() || !config.hosted_tunnel_base_url.empty()
            || !config.tunnel_url_template.empty())
        {
            if (config.transport != Transport::streamable_http)
                return Result<void>::failure(failure("connect", "validation_error",
                    "Hosted MCP tunnel must use Streamable HTTP"));
            nlohmann::json entry = {{"type", "http"}, {"tunnel_id", config.tunnel_id},
                {"protocol_version", config.protocol_version}};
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
                return Result<void>::failure(
                    failure("connect", "validation_error", "Invalid MCP HTTP URL"));
            // No unsolicited network request or implicit lifecycle handshake.
        }
        else if (config.transport == Transport::legacy_sse)
        {
            if (config.protocol_version != "2024-11-05")
                return Result<void>::failure(failure("connect", "validation_error",
                    "Legacy SSE requires protocol_version 2024-11-05"));
            auto opened = detail::open_legacy_sse(config);
            if (!opened)
                return Result<void>::failure(wrap("connect", config.server_id, std::move(*opened.error)));
            state->legacy_sse = std::move(*opened.value);
        }
        else return Result<void>::failure(
            failure("connect", "validation_error", "Unrecognized MCP transport"));
        state_ = std::move(state);
        return Result<void>::success();
    }

    Result<void> Connection::connect_from_toml(
        const std::filesystem::path& path, const std::string& server_id)
    {
        if (state_)
            return Result<void>::failure(failure(
                "connect_from_toml", "state_error", "Connection is already open"));
        if (server_id.empty())
            return Result<void>::failure(failure(
                "connect_from_toml", "validation_error", "server_id must not be empty"));
        auto configs = load_server_configs(path);
        if (!configs)
            return Result<void>::failure({"mcp_client", "connect_from_toml",
                "dependency_error", "Unable to load MCP server configuration",
                {{{"path", path.string()}, {"server_id", server_id}}},
                {std::move(*configs.error)}});
        const auto found = configs.value->find(server_id);
        if (found == configs.value->end())
            return Result<void>::failure(failure("connect_from_toml",
                "validation_error", "MCP server is not declared in TOML",
                {{{"path", path.string()}, {"server_id", server_id}}}));
        auto opened = connect(found->second);
        if (!opened)
            return Result<void>::failure({"mcp_client", "connect_from_toml",
                "dependency_error", "Unable to open configured MCP server",
                {{{"path", path.string()}, {"server_id", server_id}}},
                {std::move(*opened.error)}});
        return Result<void>::success();
    }

    Result<nlohmann::json> Connection::initialize(
        const nlohmann::json& request_id, const std::string& client_name,
        const std::string& client_version)
    {
        const auto fail = [](std::string type, std::string message,
            nlohmann::json::array_t data = {}) {
            return Result<nlohmann::json>::failure(
                {"mcp_client", "initialize", std::move(type),
                    std::move(message), std::move(data), {}});
        };
        if (!state_)
            return fail("state_error", "Connection is not open");
        if (state_->initialized)
            return fail("state_error", "MCP connection is already initialized");
        if (!(request_id.is_string() || request_id.is_number_integer())
            || client_name.empty() || client_version.empty())
            return fail("validation_error", "Invalid MCP request ID or client metadata");
        if (state_->config.protocol_version != "2025-11-25"
            && state_->config.protocol_version != "2024-11-05")
            return fail("unsupported_operation",
                "The legacy initialize handshake requires MCP 2024-11-05 or 2025-11-25");

        auto sent = send({
            {"jsonrpc", "2.0"}, {"id", request_id}, {"method", "initialize"},
            {"params", {
                {"protocolVersion", state_->config.protocol_version},
                {"capabilities", nlohmann::json::object()},
                {"clientInfo", {{"name", client_name}, {"version", client_version}}}
            }}
        });
        if (!sent)
            return Result<nlohmann::json>::failure({"mcp_client", "initialize",
                "dependency_error", "MCP initialization request failed",
                {{{"server_id", state_->config.server_id}}}, {std::move(*sent.error)}});

        std::deque<nlohmann::json> deferred;
        const auto restore = [&]() {
            state_->incoming.insert(state_->incoming.begin(),
                std::make_move_iterator(deferred.begin()), std::make_move_iterator(deferred.end()));
            deferred.clear();
        };
        nlohmann::json response;
        for (;;)
        {
            auto received = receive();
            if (!received)
            {
                restore();
                return Result<nlohmann::json>::failure({"mcp_client", "initialize",
                    "dependency_error", "MCP initialization response failed",
                    {{{"server_id", state_->config.server_id}}}, {std::move(*received.error)}});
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
        if (!response.contains("result") || !response["result"].is_object()
            || !response["result"].contains("protocolVersion")
            || !response["result"]["protocolVersion"].is_string()
            || !response["result"].contains("capabilities")
            || !response["result"]["capabilities"].is_object()
            || !response["result"].contains("serverInfo")
            || !response["result"]["serverInfo"].is_object())
            return fail("protocol_error", "Malformed MCP initialization response",
                {{{"server_id", state_->config.server_id}, {"response", response}}});
        if (response["result"]["protocolVersion"] != state_->config.protocol_version)
            return fail("protocol_error", "MCP server negotiated a different protocol version",
                {{{"server_id", state_->config.server_id},
                    {"requested_version", state_->config.protocol_version},
                    {"response", response}}});
        auto acknowledged = send({{"jsonrpc", "2.0"},
            {"method", "notifications/initialized"}});
        if (!acknowledged)
            return Result<nlohmann::json>::failure({"mcp_client", "initialize",
                "dependency_error", "Unable to acknowledge MCP initialization",
                {{{"server_id", state_->config.server_id}}},
                {std::move(*acknowledged.error)}});
        state_->initialized = true;
        return Result<nlohmann::json>::success(std::move(response["result"]));
    }

    bool Connection::initialized() const noexcept
    {
        return state_ && state_->initialized;
    }

    Result<nlohmann::json> Connection::discover(
        const nlohmann::json& request_id, const std::string& client_name,
        const std::string& client_version)
    {
        const auto fail = [](std::string type, std::string message,
            nlohmann::json::array_t data = {}) {
            return Result<nlohmann::json>::failure(
                {"mcp_client", "discover", std::move(type),
                    std::move(message), std::move(data), {}});
        };
        if (!state_)
            return fail("state_error", "Connection is not open");
        if (state_->initialized)
            return fail("state_error", "MCP connection was already established");
        if (!(request_id.is_string() || request_id.is_number_integer())
            || client_name.empty() || client_version.empty())
            return fail("validation_error", "Invalid MCP request ID or client metadata");
        if (state_->config.protocol_version != "2026-07-28")
            return fail("unsupported_operation",
                "server/discover requires the explicitly configured 2026-07-28 protocol");

        auto sent = send({
            {"jsonrpc", "2.0"}, {"id", request_id}, {"method", "server/discover"},
            {"params", {{"_meta", {
                {"io.modelcontextprotocol/protocolVersion", state_->config.protocol_version},
                {"io.modelcontextprotocol/clientInfo",
                    {{"name", client_name}, {"version", client_version}}},
                {"io.modelcontextprotocol/clientCapabilities", nlohmann::json::object()}
            }}}}
        });
        if (!sent)
            return Result<nlohmann::json>::failure({"mcp_client", "discover",
                "dependency_error", "MCP discovery request failed",
                {{{"server_id", state_->config.server_id}}}, {std::move(*sent.error)}});

        std::deque<nlohmann::json> deferred;
        const auto restore = [&]() {
            state_->incoming.insert(state_->incoming.begin(),
                std::make_move_iterator(deferred.begin()), std::make_move_iterator(deferred.end()));
            deferred.clear();
        };
        nlohmann::json response;
        for (;;)
        {
            auto received = receive();
            if (!received)
            {
                restore();
                return Result<nlohmann::json>::failure({"mcp_client", "discover",
                    "dependency_error", "MCP discovery response failed",
                    {{{"server_id", state_->config.server_id}}}, {std::move(*received.error)}});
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
        if (!response.contains("result") || !response["result"].is_object()
            || !response["result"].contains("resultType")
            || response["result"]["resultType"] != "complete"
            || !response["result"].contains("supportedVersions")
            || !response["result"]["supportedVersions"].is_array()
            || !response["result"].contains("capabilities")
            || !response["result"]["capabilities"].is_object())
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
        if (!state_) return Result<void>::failure(
            failure("send", "state_error", "Connection is not open"));
        if (!valid_message(message))
            return Result<void>::failure(
                failure("send", "validation_error", "Invalid JSON-RPC 2.0 message"));
        const bool request = message.contains("method") && message.contains("id");
        const auto key = request ? message["id"].dump() : std::string{};
        if (request && state_->pending.contains(key))
            return Result<void>::failure(failure("send", "state_error",
                "Duplicate outstanding JSON-RPC request ID", {{{"id", message["id"]}}}));
        if (state_->stdio)
        {
            const auto result = state_->stdio->write_line(message.dump());
            if (!result)
                return Result<void>::failure(
                    wrap("send", state_->config.server_id, std::move(*result.error)));
        }
        else if (state_->legacy_sse)
        {
            const auto result = detail::post_legacy_sse(
                state_->config, state_->legacy_sse->endpoint(), message);
            if (!result)
                return Result<void>::failure(
                    wrap("send", state_->config.server_id, std::move(*result.error)));
        }
        else
        {
            auto result = detail::post_http(
                state_->config, state_->legacy_session_id, message);
            if (!result)
                return Result<void>::failure(
                    wrap("send", state_->config.server_id, std::move(*result.error)));
            if (!result.value->session_id.empty()
                && state_->config.protocol_version == "2025-11-25")
                state_->legacy_session_id = std::move(result.value->session_id);
            for (auto& item : result.value->messages)
                state_->incoming.push_back(std::move(item));
        }
        if (request) state_->pending.insert(key);
        return Result<void>::success();
    }

    Result<nlohmann::json> Connection::receive()
    {
        if (!state_) return Result<nlohmann::json>::failure(
            failure("receive", "state_error", "Connection is not open"));
        nlohmann::json message;
        if (!state_->incoming.empty())
        {
            message = std::move(state_->incoming.front());
            state_->incoming.pop_front();
        }
        else if (state_->stdio)
        {
            auto line = state_->stdio->read_line();
            if (!line)
                return Result<nlohmann::json>::failure(
                    wrap("receive", state_->config.server_id, std::move(*line.error)));
            try { message = nlohmann::json::parse(*line.value); }
            catch (const std::exception& ex)
            {
                return Result<nlohmann::json>::failure(
                    failure("receive", "protocol_error", ex.what(),
                        {{{"server_id", state_->config.server_id}, {"raw", *line.value}}}));
            }
        }
        else if (state_->legacy_sse)
        {
            auto event = state_->legacy_sse->receive(state_->config.timeout_ms);
            if (!event)
                return Result<nlohmann::json>::failure(
                    wrap("receive", state_->config.server_id, std::move(*event.error)));
            message = std::move(*event.value);
        }
        else if (state_->http_subscription)
        {
            auto event = state_->http_subscription->receive(state_->config.timeout_ms);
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
                return Result<nlohmann::json>::failure(
                    failure("receive", "protocol_error", "Unmatched JSON-RPC response ID",
                        {{{"id", message["id"]}, {"server_id", state_->config.server_id},
                            {"response", message}}}));
        }
        return Result<nlohmann::json>::success(std::move(message));
    }

    Result<void> Connection::subscribe_http_notifications(const std::string& last_event_id)
    {
        if (!state_ || !state_->initialized)
            return Result<void>::failure(failure("subscribe_http_notifications",
                "state_error", "MCP connection must be ready before subscribing"));
        if (state_->config.transport != Transport::streamable_http
            || state_->config.protocol_version != "2025-11-25")
            return Result<void>::failure(failure("subscribe_http_notifications",
                "unsupported_operation", "Standalone GET is only supported for HTTP MCP 2025-11-25"));
        if (state_->http_subscription)
            return Result<void>::failure(failure("subscribe_http_notifications",
                "state_error", "MCP HTTP notification stream is already subscribed"));
        auto subscription = detail::open_streamable_sse(
            state_->config, state_->legacy_session_id, last_event_id);
        if (!subscription)
            return Result<void>::failure(wrap("subscribe_http_notifications",
                state_->config.server_id, std::move(*subscription.error)));
        state_->http_subscription = std::move(*subscription.value);
        return Result<void>::success();
    }

    Result<void> Connection::unsubscribe_http_notifications()
    {
        if (!state_)
            return Result<void>::failure(failure("unsubscribe_http_notifications",
                "state_error", "Connection is not open"));
        if (state_->http_subscription)
        {
            state_->http_subscription->cancel();
            state_->http_subscription.reset();
        }
        return Result<void>::success();
    }

    std::string Connection::subscription_last_event_id() const
    {
        if (!state_) return {};
        if (state_->legacy_sse) return state_->legacy_sse->last_event_id();
        if (state_->http_subscription) return state_->http_subscription->last_event_id();
        return {};
    }

    Result<nlohmann::json> Connection::request_with_mrtr(
        const nlohmann::json& request, const MrtrInputHandler& answer_input,
        const MrtrIdFactory& next_request_id, std::uint32_t max_rounds)
    {
        const auto fail = [](std::string type, std::string message,
            nlohmann::json::array_t data = {}) {
            return Result<nlohmann::json>::failure(
                {"mcp_client", "request_with_mrtr", std::move(type),
                    std::move(message), std::move(data), {}});
        };
        if (!state_ || !state_->initialized)
            return fail("state_error", "MCP connection must be ready before MRTR");
        if (state_->config.protocol_version != "2026-07-28")
            return fail("unsupported_operation", "MRTR requires MCP 2026-07-28");
        if (!valid_message(request) || !request.contains("method") || !request.contains("id")
            || request.value("method", std::string{}) == "server/discover"
            || (request.contains("params") && !request["params"].is_object())
            || max_rounds == 0)
            return fail("validation_error", "MRTR requires a client JSON-RPC request, object params and positive round limit");

        auto original = request;
        if (!original.contains("params")) original["params"] = nlohmann::json::object();
        auto& params = original["params"];
        if (!params.contains("_meta")) params["_meta"] = nlohmann::json::object();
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
                return Result<nlohmann::json>::failure({"mcp_client", "request_with_mrtr",
                    "dependency_error", "Unable to send MCP MRTR request",
                    {{{"round", round}}}, {std::move(*sent.error)}});

            std::deque<nlohmann::json> deferred;
            const auto restore = [&]() {
                state_->incoming.insert(state_->incoming.begin(),
                    std::make_move_iterator(deferred.begin()), std::make_move_iterator(deferred.end()));
            };
            nlohmann::json response;
            for (;;)
            {
                auto received = receive();
                if (!received)
                {
                    restore();
                    return Result<nlohmann::json>::failure({"mcp_client", "request_with_mrtr",
                        "dependency_error", "Unable to receive MCP MRTR response",
                        {{{"round", round}}}, {std::move(*received.error)}});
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
            if (response.contains("error")) return Result<nlohmann::json>::success(std::move(response));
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
            if (!result.contains("requestState")
                && (!result.contains("inputRequests") || result["inputRequests"].empty()))
                return fail("protocol_error", "MRTR input_required contains no input or request state");

            nlohmann::json input_responses = nlohmann::json::object();
            if (result.contains("inputRequests"))
                for (auto it = result["inputRequests"].begin(); it != result["inputRequests"].end(); ++it)
                {
                    if (it.key().empty() || !it.value().is_object()
                        || !it.value().contains("method") || !it.value()["method"].is_string())
                        return fail("protocol_error", "MRTR input request is malformed");
                    const auto method = it.value()["method"].get<std::string>();
                    if (method != "elicitation/create" && method != "sampling/createMessage"
                        && method != "roots/list")
                        return fail("unsupported_operation", "Unsupported MRTR input method",
                            {{{"method", method}, {"key", it.key()}}});
                    if (!answer_input)
                        return fail("state_error", "MRTR input handler is not configured",
                            {{{"method", method}, {"key", it.key()}}});
                    Result<nlohmann::json> answer;
                    try { answer = answer_input(it.key(), it.value()); }
                    catch (const std::exception& ex)
                    {
                        return fail("dependency_error", "MRTR input handler threw an exception",
                            {{{"key", it.key()}, {"message", ex.what()}}});
                    }
                    if (!answer)
                        return Result<nlohmann::json>::failure({"mcp_client", "request_with_mrtr",
                            "dependency_error", "MRTR input handler rejected a requested input",
                            {{{"key", it.key()}, {"method", method}}}, {std::move(*answer.error)}});
                    if (!answer.value->is_object())
                        return fail("validation_error", "MRTR input handler must return a result object",
                            {{{"key", it.key()}}});
                    input_responses[it.key()] = std::move(*answer.value);
                }
            nlohmann::json fresh_id;
            try { fresh_id = next_request_id(attempt["id"], round + 1); }
            catch (const std::exception& ex)
            {
                return fail("dependency_error", "MRTR request-ID factory threw an exception",
                    {{{"message", ex.what()}}});
            }
            if (!(fresh_id.is_string() || fresh_id.is_number_integer())
                || !used_ids.insert(fresh_id.dump()).second)
                return fail("validation_error", "MRTR retry requires a new unique JSON-RPC ID");
            attempt = original;
            attempt["id"] = std::move(fresh_id);
            if (!input_responses.empty()) attempt["params"]["inputResponses"] = std::move(input_responses);
            if (result.contains("requestState"))
                attempt["params"]["requestState"] = result["requestState"];
        }
        return fail("resource_limit", "MRTR exceeded maximum round count");
    }

    Result<void> Connection::disconnect()
    {
        if (!state_) return Result<void>::success();
        auto state = std::move(state_);
        if (state->stdio)
        {
            auto result = state->stdio->stop();
            if (!result)
                return Result<void>::failure(
                    wrap("disconnect", state->config.server_id, std::move(*result.error)));
        }
        if (state->legacy_sse) state->legacy_sse->cancel();
        if (state->http_subscription) state->http_subscription->cancel();
        return Result<void>::success();
    }
    bool Connection::connected() const noexcept { return state_ != nullptr; }
    std::string Connection::server_id() const
    {
        return state_ ? state_->config.server_id : std::string{};
    }
}
