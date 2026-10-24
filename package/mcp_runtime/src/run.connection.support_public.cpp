#include "run.public.h"
#include <Windows.h>
#include <filesystem>
#include <vector>

namespace mcp_runtime::detail {
Json status(const Server& server) {
    return {{"id", server.config.server_id}, {"name", server.entry.value("name", server.config.server_id)},
        {"description", server.entry.value("description", std::string{})},
        {"connected", server.ready.load()}, {"generation", server.generation}};
}
Result connection(State& state, const Json& request) {
    const auto method = request.at("method").get<std::string>();
    if (method == "list") {
        auto servers = Json::array();
        std::lock_guard lock(state.mutex);
        for (const auto& [id, server] : state.servers)
            if (server->ready.load()) servers.push_back(status(*server));
        return Result::success({{"servers", std::move(servers)}});
    }
    const auto id = request.at("server_id").get<std::string>();
    std::shared_ptr<Server> server;
    if (method == "connect") {
        const auto& entry = request.at("entry");
        auto config = mcp_client::parse_server_config(id, entry);
        if (!config) return Result::failure(std::move(*config.error));
        if ((entry.contains("name") && !entry["name"].is_string())
            || (entry.contains("description") && !entry["description"].is_string()))
            return Result::failure({"mcp_runtime", "connect", "validation_error", "Invalid MCP metadata", {{{"server_id", id}}}, {}});
        {
            std::lock_guard lock(state.mutex);
            const auto old = state.servers.find(id);
            if (old != state.servers.end()) {
                if (old->second->ready.load()) return Result::success(status(*old->second));
                if (old->second->connecting.load())
                    return Result::failure({"mcp_runtime", "connect", "state_error", "MCP connection is already starting", {{{"server_id", id}}}, {}});
            }
            server = std::make_shared<Server>(std::move(*config.value), entry,
                state.identity + "." + std::to_string(state.next_generation.fetch_add(1)), state.closing.get_token());
            state.servers[id] = server;
        }
        std::lock_guard operation(server->operation);
        auto transport = server->config;
        if (transport.transport == mcp_client::Transport::stdio) {
            // Host supplies the policy once at service startup. MCP servers
            // never choose their sandbox boundary or receive the Host workspace.
            if (state.sandbox_policy.is_null()) return Result::failure({"mcp_runtime", "connect",
                "permission_denied", "Host did not configure the mandatory MCP stdio sandbox", {}, {}});
            std::vector<wchar_t> path(32768);
            const auto length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
            if (!length || length >= path.size()) return Result::failure({"mcp_runtime", "connect",
                "system_error", "Unable to resolve the trusted MCP sandbox executable", {{{"code", GetLastError()}}}, {}});
            std::filesystem::path native(path.data(), path.data() + length);
            transport.command = native.string();
            transport.args = native.filename() == L"homegrowth_harness.exe"
                ? std::vector<std::string>{"--", "mcp_client_runtime", "--stdio-sandbox"}
                : std::vector<std::string>{"--stdio-sandbox"};
            transport.cwd.clear();
            transport.env.clear();
        }
        auto opened = server->connection.connect(transport);
        if (!opened) { server->connecting = false; return Result::failure(std::move(*opened.error)); }
        if (transport.transport == mcp_client::Transport::stdio) {
            auto launched = server->connection.send({{"jsonrpc", "2.0"},
                {"method", "notifications/hh-sandbox-launch"},
                {"sandbox", state.sandbox_policy},
                {"server", {{"command", server->config.command}, {"args", server->config.args},
                    {"cwd", server->config.cwd.empty() ? Json(nullptr) : Json(server->config.cwd.string())},
                    {"env", server->config.env}}}, {"version", 1}});
            if (!launched) {
                server->connecting = false;
                auto closed = server->connection.disconnect();
                if (!closed) return Result::failure({"mcp_runtime", "connect", "dependency_error",
                    "Sandbox bootstrap and cleanup failed", {}, {std::move(*launched.error), std::move(*closed.error)}});
                return Result::failure(std::move(*launched.error));
            }
        }
        auto ready = server->config.protocol_version == "2026-07-28"
            ? server->connection.discover("discover", "homegrowh-harness", "1")
            : server->connection.initialize("initialize", "homegrowh-harness", "1");
        if (!ready) {
            server->connecting = false;
            auto closed = server->connection.disconnect();
            if (!closed) return Result::failure({"mcp_runtime", "connect", "dependency_error",
                "MCP readiness and cleanup failed", {{{"server_id", id}}}, {std::move(*ready.error), std::move(*closed.error)}});
            return Result::failure(std::move(*ready.error));
        }
        server->ready = true;
        server->connecting = false;
        return Result::success(status(*server));
    }
    {
        std::lock_guard lock(state.mutex);
        const auto found = state.servers.find(id);
        if (found == state.servers.end()) return Result::success({{"id", id}, {"connected", false}});
        server = found->second;
    }
    std::lock_guard operation(server->operation);
    server->ready = false;
    auto closed = server->connection.disconnect();
    if (!closed) return Result::failure(std::move(*closed.error));
    return Result::success(status(*server));
}
}
