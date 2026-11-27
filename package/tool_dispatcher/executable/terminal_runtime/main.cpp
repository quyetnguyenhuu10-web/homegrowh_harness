#include <native/tool/terminal/registry.h>
#include <native/runtime_requirements.h>
#include <native/error.shared_leaf.h>
#include <message_hub/message_hub.h>
#include <native/tool/terminal/reply_frames.h>
#include <algorithm>
#include <iostream>
#include <filesystem>
#include <optional>
#include <string>
#include <thread>
#include <atomic>
#include <Windows.h>
#include "live_stream.h"
#include "delta_forwarder.h"
#include "owner_lifetime.h"
#include <native/tool/terminal/daemon_scope.shared_leaf.h>
#include <stop_token>

// Resident process: owner of PTY handles, sandbox workers and per-command
// logs for a conversation. Session disconnect only ends an IPC client;
// terminal_shutdown closes workers and removes logs before Host Job teardown.
int main(int argc, char** argv)
{
    using namespace tool_dispatcher;
    using namespace tool_dispatcher::native;
    using json = nlohmann::json;
    // This resident process owns its Event Port capability independently of a
    // Session; every PTY in its registry receives this immutable binding.
    const EventPortCapabilities port{
        static_cast<decltype(EventPortCapabilities::register_operation)>(&event_port::port),
        static_cast<decltype(EventPortCapabilities::read_operation)>(&event_port::port),
        static_cast<decltype(EventPortCapabilities::emit_operation)>(&event_port::port),
        static_cast<decltype(EventPortCapabilities::close_operation)>(&event_port::port)};
    if (argc != 2 && argc != 3)
        return 2;
    if (GetEnvironmentVariableW(L"HH_CLI_JOB_BOUND", nullptr, 0) != 0)
    {
        BOOL in_job = FALSE;
        if (!IsProcessInJob(GetCurrentProcess(), nullptr, &in_job) || !in_job)
        {
            std::cerr << "Terminal Runtime is not inside the required Host Job Object\n";
            return 9;
        }
    }
    const std::string endpoint = argv[1];
    const std::string lifetime_endpoint = argc == 3 ? argv[2] : "";
    const auto pipe = R"(\\.\pipe\)" + endpoint;
    message_hub::Config config;
    config.endpoint = pipe;
    config.workers = 3;
    message_hub::Server server(config);
    if (!server.start().ok())
        return 3;
    auto receiver_result = message_hub::Client::connect(pipe);
    if (!receiver_result.ok())
        return 4;
    auto receiver = std::move(*receiver_result.value);
    auto hub = std::make_shared<tool_dispatcher_terminal::LiveStream>();
    const auto stream_identity = endpoint.substr(std::string("hh-terminal-v2-").size());
    const auto marker = stream_identity.rfind("-g-");
    const auto stream_owner = lifetime_endpoint.empty() ? stream_identity : stream_identity.substr(0, marker);
    const auto commands = "terminal." + stream_owner + ".commands";
    const auto command_handle = receiver->register_address(commands);
    if (!command_handle.ok())
        return 5;
    // A separate client owns outbound streams and command replies. It stays
    // alive after the Host disconnects, just like the ConPTY registry.
    auto sender_result = message_hub::Client::connect(pipe);
    if (!sender_result.ok())
        return 6;
    auto sender = std::shared_ptr<message_hub::Client>(std::move(*sender_result.value));
    const auto delivery_address = "terminal." + stream_owner + ".daemon.delivery";
    const auto delivery_handle = sender->register_address(delivery_address);
    if (!delivery_handle.ok())
        return 8;
    std::optional<TerminalRegistry> registry;
    std::shared_ptr<tool_dispatcher_terminal::DeltaForwarder> desktop_deltas;
    std::string desktop_endpoint, desktop_address;
    std::string owner;
    std::stop_source owner_stop;
    std::atomic<DWORD> owner_wait_error{ERROR_SUCCESS};
    std::optional<std::stop_callback<std::function<void()>>> stop_registry;
    std::unique_ptr<terminal_owner_lifetime::Watch> owner_watch;
    if (!lifetime_endpoint.empty())
    {
        try
        {
            owner_watch = std::make_unique<terminal_owner_lifetime::Watch>(lifetime_endpoint, [&](DWORD error) {
                owner_wait_error.store(error);
                owner_stop.request_stop();
                // Interrupt transport at the server boundary. Client::close()
                // resets its transport and must not race a concurrent send/ACK.
                server.stop();
            });
        }
        catch (...)
        {
            std::cerr << json(exception_error("terminal_owner_lifetime", std::current_exception())).dump() << '\n';
            return 10;
        }
    }
    for (;;)
    {
        auto received = receiver->receive(*command_handle.value);
        if (!received.ok())
        {
            if (!owner_stop.stop_requested()) return 7;
            // Only this serialized executor mutates the registry during cleanup.
            try { if (registry) registry->shutdown(); }
            catch (...) {
                std::cerr << json(exception_error("terminal_owner_cleanup", std::current_exception())).dump() << '\n';
                return 11;
            }
            if (const auto code = owner_wait_error.load(); code != ERROR_SUCCESS)
            {
                std::cerr << json(Error{"terminal_runtime", "terminal_owner_lifetime", "system_error",
                    "Owner process wait failed", {{{"api", "WaitForMultipleObjects"}, {"code", code}}}, {}}).dump() << '\n';
                return 12;
            }
            return 0;
        }
        if (received.value->kind != message_hub::MessageKind::data)
            continue;
        json result;
        bool shutting_down = false;
        std::string reply_address;
        std::string request_id;
        try
        {
            const auto request = json::from_cbor(received.value->payload);
            reply_address = request.at("reply_address").get<std::string>();
            request_id = request.at("request_id").get<std::string>();
            if (reply_address.empty() || request_id.empty())
                throw ErrorException(Error{"terminal_runtime",
                                           "request",
                                           "validation_error",
                                           "Terminal reply address and request ID are required",
                                           {},
                                           {}});
            if (request.at("version").get<int>() != 1)
                throw ErrorException(Error{"terminal_runtime",
                                           "request",
                                           "protocol_error",
                                           "Unsupported terminal protocol",
                                           {},
                                           {}});
            const auto claimed_owner = request.at("owner_id").get<std::string>();
            if (claimed_owner != stream_owner || claimed_owner.empty())
                throw ErrorException(Error{"terminal_runtime",
                                           "owner",
                                           "permission_denied",
                                           "Terminal IPC endpoint does not belong to this conversation",
                                           {},
                                           {}});
            if (request.value("operation", std::string{}) == "subscribe")
            {
                const auto stream_address = request.at("stream_address").get<std::string>();
                if (stream_address.empty() ||
                    stream_address.rfind("terminal." + stream_owner + ".stream.", 0) != 0)
                    throw ErrorException(Error{"terminal_runtime",
                                               "subscribe",
                                               "permission_denied",
                                               "Invalid terminal stream address",
                                               {},
                                               {}});
                result = {{"ok", true}, {"value", {{"subscribed", true}}}, {"error", nullptr}};
                result["request_id"] = request_id;
                const auto packet = json::to_cbor(result);
                if (sender->send(reply_address, packet).ok())
                    hub->subscribe(sender, stream_address);
                continue;
            }
            if (request.value("operation", std::string{}) == "subscribe_command")
            {
                if (request.contains("commandId"))
                    throw ErrorException(Error{"terminal_runtime",
                                               "subscribe_command",
                                               "validation_error",
                                               "commandId is no longer accepted",
                                               {},
                                               {}});
                const auto terminal_id = request.at("terminalId").get<std::string>();
                const auto stream_address = request.at("stream_address").get<std::string>();
                // Bind terminalId to its owner-scoped subscription address.
                const auto required = "terminal." + stream_owner + ".c.";
                if (terminal_id.rfind("term-", 0) != 0 || stream_address.rfind(required, 0) != 0 ||
                    stream_address.size() > 128 || stream_address.size() <= required.size())
                    throw ErrorException(Error{"terminal_runtime",
                                               "subscribe_command",
                                               "permission_denied",
                                               "Invalid command-scoped stream address",
                                               {},
                                               {}});
                result = {{"ok", true}, {"value", {{"subscribed", true}}}, {"error", nullptr}};
                result["request_id"] = request_id;
                if (sender->send(reply_address, json::to_cbor(result)).ok())
                    hub->subscribe_command(sender, terminal_id, stream_address);
                continue;
            }
            if (request.value("operation", std::string{}) == "subscribe_completion")
            {
                if (request.contains("commandId"))
                    throw ErrorException(Error{"terminal_runtime",
                                               "subscribe_completion",
                                               "validation_error",
                                               "commandId is no longer accepted",
                                               {},
                                               {}});
                const auto terminal_id = request.at("terminalId").get<std::string>();
                const auto deadline_ms = request.at("deadline_ms").get<std::uint32_t>();
                const auto address = request.at("stream_address").get<std::string>();
                const auto prefix = "terminal." + stream_owner + ".c.";
                if (terminal_id.rfind("term-", 0) != 0 || deadline_ms > pipe_completion_wait_ms ||
                    address.rfind(prefix, 0) != 0 || address.size() > 128 || address.size() <= prefix.size())
                    throw ErrorException(Error{"terminal_runtime",
                                               "subscribe_completion",
                                               "permission_denied",
                                               "Invalid native completion subscription",
                                               {},
                                               {}});
                result = {{"ok", true}, {"value", {{"subscribed", true}}}, {"error", nullptr}};
                result["request_id"] = request_id;
                if (sender->send(reply_address, json::to_cbor(result)).ok())
                    hub->subscribe_completion(sender, terminal_id, address, deadline_ms);
                continue;
            }
            // Session::create already canonicalizes workspace; a Host can
            // open the same directory through a symlink or lexical alias.
            const auto workspace = std::filesystem::canonical(
                std::filesystem::u8path(request.at("workspace").get<std::string>()));
            const auto conversation_db_path =
                std::filesystem::u8path(request.at("conversation_db_path").get<std::string>());
            const auto conversation_id = request.value("conversation_id", std::string{});
            const auto delta_endpoint = request.value("terminal_delta_endpoint", std::string{});
            const auto delta_address = request.value("terminal_delta_address", std::string{});
            if ((!conversation_id.empty() && conversation_id != claimed_owner) ||
                (delta_endpoint.empty() != delta_address.empty()) ||
                (!delta_address.empty() && (conversation_id.empty() || delta_address.size() > 128)))
                throw ErrorException(Error{"terminal_runtime",
                                           "delta_route",
                                           "permission_denied",
                                           "Invalid conversation identity or Desktop delta route",
                                           {},
                                           {}});
            if (delta_endpoint != lifetime_endpoint ||
                endpoint != terminal_daemon_scope::endpoint(claimed_owner, delta_endpoint, delta_address))
                throw ErrorException(Error{"terminal_runtime", "owner", "permission_denied",
                    "Terminal daemon belongs to another backend generation",
                    {{{"field", "terminal_delta_address"}}}, {}});
            if (conversation_db_path.empty() || !conversation_db_path.is_absolute() ||
                conversation_db_path.filename() != std::filesystem::path(claimed_owner))
                throw ErrorException(Error{"terminal_runtime",
                                           "conversation_db_path",
                                           "permission_denied",
                                           "Terminal log directory must belong to this conversation",
                                           {},
                                           {}});
            const auto runtime_path = std::filesystem::u8path(request.at("runtime_path").get<std::string>());
            const auto timeout = request.at("timeout_ms").get<std::uint32_t>();
            auto runtime = load_runtime_requirements(runtime_path);
            const auto selected_network = request.at("network").get<std::string>();
            if (selected_network != "none" && selected_network != "internet_client")
                throw ErrorException(Error{
                    "terminal_runtime", "network", "validation_error", "Invalid network choice", {}, {}});
            const auto network = selected_network == "none"
                                     ? account_sandbox::network_access::none
                                     : account_sandbox::network_access::internet_client;
            if (std::find(runtime.allowed_network_access.begin(), runtime.allowed_network_access.end(),
                          network) == runtime.allowed_network_access.end())
                throw ErrorException(Error{"terminal_runtime",
                                           "network",
                                           "permission_denied",
                                           "Network policy is not allowed by runtimev2.toml",
                                           {},
                                           {}});
            if (request.contains("host_loopback") && !request.at("host_loopback").is_boolean())
                throw ErrorException(Error{"terminal_runtime",
                                           "host_loopback",
                                           "validation_error",
                                           "host_loopback must be boolean",
                                           {},
                                           {}});
            const bool host_loopback = request.value("host_loopback", false);
            const auto& plan = request.at("plan");
            const auto operation = plan.at("operation").get<std::string>();
            bool trusted_unsandboxed = false;
            if (request.contains("terminal_unsandboxed") ||
                request.contains("session_unsandboxed_capability"))
            {
                if (operation != "terminal_run" || !request.value("terminal_unsandboxed", false) ||
                    !request.at("terminal_unsandboxed").is_boolean() ||
                    !request.contains("session_unsandboxed_capability") ||
                    !request.at("session_unsandboxed_capability").is_string())
                    throw ErrorException(
                        Error{"terminal_runtime",
                              "terminal_unsandboxed",
                              "permission_denied",
                              "Unrestricted terminal request requires a trusted native Session capability",
                              {},
                              {}});
                wchar_t inherited_cap[80]{};
                const DWORD length = GetEnvironmentVariableW(L"HH_NATIVE_TERMINAL_GRANT_CAP", inherited_cap,
                                                             static_cast<DWORD>(std::size(inherited_cap)));
                std::string expected;
                if (length == 64)
                    for (DWORD index = 0; index < length; ++index)
                        expected.push_back(static_cast<char>(inherited_cap[index]));
                const auto& supplied =
                    request.at("session_unsandboxed_capability").get_ref<const std::string&>();
                if (length != 64 || supplied.size() != 64 || supplied != expected ||
                    !plan.contains("sandbox") || !plan.at("sandbox").is_boolean() ||
                    plan.at("sandbox").get<bool>())
                    throw ErrorException(Error{"terminal_runtime",
                                               "terminal_unsandboxed",
                                               "permission_denied",
                                               "Native terminal unsandboxed capability was rejected",
                                               {},
                                               {}});
                trusted_unsandboxed = true;
            }
            // Top-level native Session metadata, never a model/tool plan field.
            // Revalidate every grant against the current workspace, runtime
            // deny-write carveout and reparse-point checks before PSEC spawn.
            std::vector<std::filesystem::path> command_grants;
            if (request.contains("session_write_grants"))
            {
                if (operation != "terminal_run" || !request.at("session_write_grants").is_array())
                    throw ErrorException(
                        Error{"terminal_runtime",
                              "write_grants",
                              "protocol_error",
                              "External write grants are allowed only on native TerminalRun requests",
                              {},
                              {}});
                account_sandbox::native_request authorized;
                authorized.workspace = workspace;
                authorized.deny_write_paths.push_back(runtime.runtime_path);
                if (!request.at("session_write_grants").empty())
                {
                    wchar_t inherited_cap[80]{};
                    const DWORD length =
                        GetEnvironmentVariableW(L"HH_NATIVE_TERMINAL_GRANT_CAP", inherited_cap,
                                                static_cast<DWORD>(std::size(inherited_cap)));
                    const auto claimed = request.value("session_grant_capability", std::string{});
                    std::string expected;
                    if (length == 64)
                        for (DWORD index = 0; index < length; ++index)
                            expected.push_back(static_cast<char>(inherited_cap[index]));
                    if (length != 64 || claimed.size() != 64 || claimed != expected)
                        throw ErrorException(
                            Error{"terminal_runtime",
                                  "write_grants",
                                  "permission_denied",
                                  "External write grants require a native Session capability",
                                  {},
                                  {}});
                }
                for (const auto& encoded : request.at("session_write_grants"))
                {
                    if (!encoded.is_string())
                        throw ErrorException(Error{"terminal_runtime",
                                                   "write_grants",
                                                   "validation_error",
                                                   "External write grant must be a path",
                                                   {},
                                                   {}});
                    const auto path = std::filesystem::u8path(encoded.get<std::string>());
                    auto granted = account_sandbox::grant_write(authorized, path);
                    if (granted.error)
                        throw ErrorException(Error{"terminal_runtime",
                                                   "write_grants",
                                                   "permission_denied",
                                                   "Native terminal write grant validation failed",
                                                   {},
                                                   {}});
                }
                command_grants = std::move(authorized.write_paths);
            }
            if (registry)
            {
                const auto mismatches = registry->policy_mismatches(workspace, runtime);
                if (owner != claimed_owner || !mismatches.empty() ||
                    !registry->owns_conversation_path(conversation_db_path) ||
                    desktop_endpoint != delta_endpoint || desktop_address != delta_address)
                {
                    nlohmann::json data = nlohmann::json::array();
                    if (owner != claimed_owner)
                        data.push_back({{"field", "terminal_owner_id"}});
                    if (!registry->owns_conversation_path(conversation_db_path))
                        data.push_back({{"field", "conversation_db_path"}});
                    if (desktop_endpoint != delta_endpoint || desktop_address != delta_address)
                        data.push_back({{"field", "terminal_delta_address"}});
                    for (const auto& field : mismatches)
                        data.push_back({{"field", field}});
                    throw ErrorException(Error{"terminal_runtime",
                                               "owner",
                                               "permission_denied",
                                               "Terminal owner, workspace or filesystem policy changed",
                                               std::move(data),
                                               {}});
                }
            }
            else if (operation == "terminal_run")
            {
                // Only a tool that creates a terminal can establish the
                // registry's lifetime/timeout. The Host's early TerminalList
                // must NOT claim the registry with a UI-specific timeout.
                if (!delta_address.empty())
                    desktop_deltas = std::make_shared<tool_dispatcher_terminal::DeltaForwarder>(
                        delta_endpoint, delta_address, conversation_id);
                desktop_endpoint = delta_endpoint;
                desktop_address = delta_address;
                registry.emplace(
                    port, workspace, runtime, timeout,
                    [hub, desktop_deltas](const std::string& id, std::string_view bytes, bool completed,
                                          TerminalRegistry::CompletionTimes completion_times)
                    {
                        hub->publish(id, bytes, completed);
                        if (desktop_deltas)
                            desktop_deltas->publish(id, bytes, completed, completion_times);
                    },
                    conversation_db_path);
                stop_registry.emplace(owner_stop.get_token(), std::function<void()>([&] {
                    registry->request_shutdown();
                }));
                owner = claimed_owner;
            }
            else if (operation != "terminal_list" && operation != "terminal_snapshot" &&
                     operation != "terminal_shutdown")
            {
                throw ErrorException(Error{"terminal_runtime",
                                           "terminal_command",
                                           "validation_error",
                                           "No terminal is owned by this conversation runtime",
                                           {},
                                           {}});
            }
            if (operation == "terminal_shutdown")
            {
                // Explicit owner teardown, never inferred from EOF/Session
                // close. Kill each PTY and delete its command logs BEFORE
                // Job Object teardown can terminate this resident runtime.
                std::optional<Error> cleanup_error;
                try
                {
                    if (registry)
                        registry->shutdown();
                }
                catch (...)
                {
                    cleanup_error = exception_error("terminal_shutdown", std::current_exception());
                }
                stop_registry.reset();
                registry.reset();
                if (desktop_deltas)
                {
                    try
                    {
                        desktop_deltas->close();
                    }
                    catch (...)
                    {
                        if (!cleanup_error)
                            cleanup_error = exception_error("terminal_delta_close", std::current_exception());
                    }
                    desktop_deltas.reset();
                }
                hub->close();
                if (cleanup_error)
                    result = {{"ok", false}, {"value", nullptr}, {"error", *cleanup_error}};
                else
                    result = {{"ok", true}, {"value", {{"stopped", true}}}, {"error", nullptr}};
                shutting_down = true;
            }
            else if (operation == "terminal_snapshot" && !registry)
            {
                result = {{"ok", true}, {"value", json::array()}, {"error", nullptr}};
            }
            else if (operation == "terminal_list" && !registry)
            {
                result = {{"ok", true}, {"value", {{"terminals", json::array()}}}, {"error", nullptr}};
            }
            else
            {
                // A permanently failed delta owner cannot silently accept a new
                // terminal. Management/kill still remain available for cleanup.
                if (desktop_deltas && operation == "terminal_run")
                    desktop_deltas->check();
                result = {{"ok", true},
                          {"value", registry->execute(plan, owner_stop.get_token(), network, host_loopback, command_grants,
                                                      trusted_unsandboxed)},
                          {"error", nullptr}};
                if (desktop_deltas && operation == "terminal_run")
                    desktop_deltas->check();
            }
        }
        catch (...)
        {
            result = {{"ok", false},
                      {"value", nullptr},
                      {"error", exception_error("terminal_runtime", std::current_exception())}};
        }
        result["request_id"] = request_id;
        const auto sent =
            reply_address.empty()
                ? message_hub::Result<std::string>{}
                : send_terminal_reply(*sender, reply_address, result,
                                      shutting_down ? std::optional<std::string>{delivery_address}
                                                    : std::nullopt);
        // On explicit shutdown the final reply must reach the requesting Host
        // before the server releases its queued messages and exits.
        if (shutting_down && sent.ok())
        {
            for (;;)
            {
                auto receipt = sender->receive(*delivery_handle.value, 6000);
                if (!receipt.ok())
                    break;
                if (receipt.value->message_id != *sent.value)
                    continue;
                if (receipt.value->status == "delivered" || receipt.value->status == "failed" ||
                    receipt.value->status == "unconfirmed")
                    break;
            }
        }
        // An abandoned client must not end the owning runtime during regular requests.
        if (shutting_down)
            return 0;
    }
}
