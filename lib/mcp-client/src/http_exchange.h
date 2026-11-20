#pragma once

#include <mcp_client>

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace mcp_client::detail
{
// One synchronous Streamable HTTP exchange. JSON and SSE return the same
// JSON-RPC messages to the caller. No HTTP/SSE concept leaks to Public API.
struct HttpExchange
{
    std::vector<nlohmann::json> messages;
    std::string session_id; // 2025 only, received from server
};
Result<HttpExchange> post_http(const ServerConfig& config, const std::string& session_id,
                               const nlohmann::json& message, bool initializing);

// MCP 2024-11-05 transport: GET stays open while POST sends JSON-RPC to
// the same-origin endpoint announced by the SSE `endpoint` event.
// Reconnect is caller-driven: pass last_event_id() into a NEW subscription
// only when the caller explicitly chooses to reconnect.
class LegacySseSubscription
{
  public:
    ~LegacySseSubscription();
    LegacySseSubscription(const LegacySseSubscription&) = delete;
    LegacySseSubscription& operator=(const LegacySseSubscription&) = delete;

    const std::string& endpoint() const noexcept;
    std::string last_event_id() const;
    Result<nlohmann::json> receive(std::uint32_t timeout_ms);
    void cancel() noexcept;

  private:
    struct State;
    explicit LegacySseSubscription(std::unique_ptr<State> state);
    std::unique_ptr<State> state_;
    friend Result<std::unique_ptr<LegacySseSubscription>> open_legacy_sse(const ServerConfig&,
                                                                          const std::string&);
    friend Result<std::unique_ptr<LegacySseSubscription>>
    open_streamable_sse(const ServerConfig&, const std::string&, const std::string&);
};

Result<std::unique_ptr<LegacySseSubscription>> open_legacy_sse(const ServerConfig& config,
                                                               const std::string& last_event_id = {});
// Explicit MCP 2025-11-25 GET subscription, independent of POST exchange.
// 2026-07-28 intentionally cannot enter this removed GET subscription path.
Result<std::unique_ptr<LegacySseSubscription>> open_streamable_sse(const ServerConfig& config,
                                                                   const std::string& session_id,
                                                                   const std::string& last_event_id = {});
Result<void> post_legacy_sse(const ServerConfig& config, const std::string& endpoint_url,
                             const nlohmann::json& message, bool initializing);
} // namespace mcp_client::detail
