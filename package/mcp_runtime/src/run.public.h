#pragma once
#include <mcp_client>
#include <atomic>
#include <map>
#include <memory>
#include <mutex>
#include <stop_token>

namespace mcp_runtime::detail {
using Json = nlohmann::json;
using Error = mcp_client::Error;
using Result = mcp_client::Result<Json>;
struct Server {
    Server(mcp_client::ServerConfig value, Json metadata, std::string identity, std::stop_token closing)
        : config(std::move(value)), entry(std::move(metadata)), generation(std::move(identity)), stop(closing) {}
    mcp_client::ServerConfig config;
    const Json entry;
    const std::string generation;
    std::stop_token stop;
    std::mutex operation;
    std::atomic<bool> ready{false};
    std::atomic<bool> connecting{true};
    mcp_client::Connection connection;
};
struct State {
    std::mutex mutex;
    std::map<std::string, std::shared_ptr<Server>> servers;
    std::atomic<std::uint64_t> next_generation{1};
    std::string identity;
    std::stop_source closing;
    Json sandbox_policy;
};
Json status(const Server& server);
Result connection(State& state, const Json& request);
Result rpc(Server& server, const Json& request);
}
