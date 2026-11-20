#pragma once
#include <mcp_client>
#include <atomic>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <stop_token>
#include <string>
#include <utility>

// @shared-leaf-reason: Public dispatch, connection support and RPC support exchange the same non-copyable
// Server resource and State identity; this header defines only their representation, never workflow.
// @shared-leaf-alternatives: Merging connection/RPC with dispatch would conflate independent operations;
// Public sequencing cannot replace shared type identity, and private copies would split mutex/connection
// ownership. No common executable helper is being shared.
namespace mcp_runtime::detail
{
using Json = nlohmann::json;
using Error = mcp_client::Error;
using Result = mcp_client::Result<Json>;
struct Server
{
    Server(mcp_client::ServerConfig value, Json metadata, std::string identity, std::stop_token closing)
        : config(std::move(value)), entry(std::move(metadata)), generation(std::move(identity)), stop(closing)
    {
    }
    mcp_client::ServerConfig config;
    const Json entry;
    const std::string generation;
    std::stop_token stop;
    std::mutex operation;
    std::atomic<bool> ready{false};
    std::atomic<bool> connecting{true};
    mcp_client::Connection connection;
};
struct State
{
    std::mutex mutex;
    std::map<std::string, std::shared_ptr<Server>> servers;
    std::atomic<std::uint64_t> next_generation{1};
    std::string identity;
    std::stop_source closing;
};
} // namespace mcp_runtime::detail
