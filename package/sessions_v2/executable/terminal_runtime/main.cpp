#include <tool/terminal/registry.h>
#include <error/error.h>
#include <ipc>
#include <algorithm>
#include <iostream>
#include <filesystem>
#include <optional>
#include <string>
#include <thread>
#include "live_stream.h"

// Resident process: the one and only owner of PTY handles, sandbox workers
// and model-readable output buffers for a conversation. Session disconnect
// ends only an IPC client, not this process or any terminal.
int main(int argc, char** argv)
{
    using namespace sessions_v2;
    using namespace sessions_v2::detail;
    using json = nlohmann::json;
    if (argc != 2) return 2;
    const std::string endpoint = argv[1];
    auto listener = ipc::listen(endpoint);
    if (listener.error) return 3; // An existing daemon must never be replaced.
    auto events = ipc::listen(endpoint + "-events");
    if (events.error) return 5;
    auto hub = std::make_shared<sessions_v2_terminal::LiveStream>();
    const auto stream_owner = endpoint.substr(std::string("hh-terminal-v2-").size());
    std::thread([hub, stream_owner, server = std::move(events.value)]() mutable {
        for (;;) {
            auto accepted = ipc::accept(server);
            if (accepted.error) return;
            std::thread([hub, stream_owner, connection = std::move(accepted.value)]() mutable {
                hub->serve(std::move(connection), stream_owner);
            }).detach();
        }
    }).detach();
    std::optional<TerminalRegistry> registry;
    std::string owner;
    for (;;) {
        auto accepted = ipc::accept(listener.value);
        if (accepted.error) return 4;
        auto& connection = accepted.value;
        auto received = ipc::read(connection);
        if (received.closed || received.error) continue;
        json result;
        bool shutting_down = false;
        try {
            const auto request = json::from_cbor(received.data);
            if (request.at("version").get<int>() != 1)
                throw ErrorException(Error{"terminal_runtime", "request", "protocol_error",
                    "Unsupported terminal protocol", {}, {}});
            const auto claimed_owner = request.at("owner_id").get<std::string>();
            if (endpoint != "hh-terminal-v2-" + claimed_owner || claimed_owner.empty())
                throw ErrorException(Error{"terminal_runtime", "owner", "permission_denied",
                    "Terminal IPC endpoint does not belong to this conversation", {}, {}});
            const auto workspace = std::filesystem::u8path(request.at("workspace").get<std::string>());
            const auto runtime_path = std::filesystem::u8path(request.at("runtime_path").get<std::string>());
            const auto timeout = request.at("timeout_ms").get<std::uint32_t>();
            auto runtime = load_runtime_requirements(runtime_path);
            const auto selected_network = request.at("network").get<std::string>();
            if (selected_network != "none" && selected_network != "internet_client")
                throw ErrorException(Error{"terminal_runtime", "network", "validation_error", "Invalid network choice", {}, {}});
            const auto network = selected_network == "none"
                ? account_sandbox::network_access::none : account_sandbox::network_access::internet_client;
            if (std::find(runtime.allowed_network_access.begin(), runtime.allowed_network_access.end(), network)
                == runtime.allowed_network_access.end())
                throw ErrorException(Error{"terminal_runtime", "network", "permission_denied",
                    "Network policy is not allowed by runtimev2.toml", {}, {}});
            if (registry) {
                if (owner != claimed_owner || !registry->matches(workspace, runtime, timeout))
                    throw ErrorException(Error{"terminal_runtime", "owner", "permission_denied",
                        "Terminal owner, workspace or filesystem policy changed", {}, {}});
            } else {
                registry.emplace(workspace, runtime, timeout,
                    [hub](const std::string& id, std::string_view bytes) {
                        hub->publish(id, bytes);
                    });
                owner = claimed_owner;
            }
            const auto& plan = request.at("plan");
            if (plan.at("operation") == "terminal_shutdown") {
                // Explicit owner teardown, never inferred from EOF/Session
                // close. Gracefully join sandbox workers and release leases.
                registry.reset();
                hub->close();
                result = {{"ok", true}, {"value", {{"stopped", true}}}, {"error", nullptr}};
                shutting_down = true;
            } else {
                result = {{"ok", true}, {"value", registry->execute(plan, {}, network)},
                    {"error", nullptr}};
            }
        } catch (...) {
            result = {{"ok", false}, {"value", nullptr},
                {"error", exception_error("terminal_runtime", std::current_exception())}};
        }
        const auto sent = ipc::write(connection, json::to_cbor(result));
        (void)sent; // An abandoned client must not end the owning runtime.
        if (shutting_down) return 0;
    }
}
