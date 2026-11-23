#include <tool_dispatcher_executor.contract.h>
#include <native/error.shared_leaf.h>
#include <native/tool/tool_call.h>
#include <native/tool/mcp_exchange.h>
#include <native/runtime_requirements.h>
#include <message_hub/message_hub.h>
#include <algorithm>
#include <event_port>

#include <cstdint>
#include <exception>
#include <filesystem>
#include <iostream>
#include <memory>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string>
#include <system_error>
#include <utility>

namespace tool_dispatcher
{
namespace
{
using Json = nlohmann::json;

[[noreturn]] void invalid(const char* operation, std::string message)
{
    throw ErrorException(Error{"tool_dispatcher", operation, "validation_error", std::move(message), {}, {}});
}

std::string required_text(const Json& packet, const char* key, const char* operation)
{
    if (!packet.is_object() || !packet.contains(key) || !packet.at(key).is_string())
        invalid(operation, std::string("Expected string: ") + key);
    const auto text = packet.at(key).get<std::string>();
    if (text.empty() || text.find('\0') != std::string::npos)
        invalid(operation, std::string("Invalid string: ") + key);
    return text;
}

std::string optional_text(const Json& packet, const char* key, const char* operation)
{
    if (!packet.contains(key) || packet.at(key).is_null()) return {};
    if (!packet.at(key).is_string()) invalid(operation, std::string("Expected string: ") + key);
    const auto text = packet.at(key).get<std::string>();
    if (text.find('\0') != std::string::npos) invalid(operation, std::string("NUL in string: ") + key);
    return text;
}

std::filesystem::path absolute_path(const Json& packet, const char* key,
                                    const char* operation, bool optional = false)
{
    if (optional && (!packet.contains(key) || packet.at(key).is_null())) return {};
    const auto path = std::filesystem::u8path(required_text(packet, key, operation));
    if (!path.is_absolute()) invalid(operation, std::string("Path must be absolute: ") + key);
    return path;
}

std::uint32_t require_timeout(const Json& packet, const char* key)
{
    if (!packet.contains(key) || !packet.at(key).is_number_unsigned())
        invalid("init", std::string("Expected unsigned timeout: ") + key);
    const auto timeout = packet.at(key).get<std::uint64_t>();
    if (timeout == 0 || timeout > UINT32_MAX) invalid("init", "Invalid timeout value");
    return static_cast<std::uint32_t>(timeout);
}
} // namespace

struct ToolExecutor final
{
    native::RuntimeRequirements runtime;
    std::filesystem::path runtime_path;
    std::filesystem::path workspace;
    Json definitions;
    std::set<std::string> names;
    std::uint32_t timeout = 0;
    std::unique_ptr<native::ToolCallHandler> handler;
};

std::shared_ptr<ToolExecutor> open_tool_executor(const nlohmann::json& init,
                                                 native::EventPortCapabilities port)
{
    if (!init.is_object() || init.value("version", 0) != 1 ||
        init.value("operation", "") != "init")
        invalid("init", "Expected version 1 init packet");
    if (init.contains("terminal_log_directory") || init.contains("conversation_db_path"))
        invalid("init", "Terminal log storage is resolved by Terminal Runtime, not supplied by JSONL");
    auto executor = std::make_shared<ToolExecutor>();
    executor->workspace = std::filesystem::canonical(absolute_path(init, "workspace_path", "init"));
    executor->runtime_path = absolute_path(init, "runtime_path", "init");
    executor->runtime = native::load_runtime_requirements(executor->runtime_path);
    const auto network = required_text(init, "network_access", "init");
    if (network == "none") executor->runtime.network = account_sandbox::network_access::none;
    else if (network == "internet_client")
        executor->runtime.network = account_sandbox::network_access::internet_client;
    else invalid("init", "Invalid network access");
    if (std::find(executor->runtime.allowed_network_access.begin(),
                  executor->runtime.allowed_network_access.end(), executor->runtime.network) ==
        executor->runtime.allowed_network_access.end())
        invalid("init", "Network access was not approved by runtime policy");
    for (const char* key : {"workspace_read_only", "host_loopback"})
        if (!init.contains(key) || !init.at(key).is_boolean())
            invalid("init", std::string("Expected boolean: ") + key);
    executor->runtime.workspace_read_only = init.at("workspace_read_only").get<bool>();
    executor->runtime.host_loopback = init.at("host_loopback").get<bool>();
    if (!init.contains("write_paths") || !init.at("write_paths").is_array())
        invalid("init", "write_paths must be an array");
    for (const auto& item : init.at("write_paths"))
    {
        if (!item.is_string()) invalid("init", "write_paths must contain paths");
        const auto path = std::filesystem::u8path(item.get<std::string>());
        if (!path.is_absolute()) invalid("init", "write_paths must contain absolute paths");
        executor->runtime.write_paths.push_back(path);
    }
    if (!init.contains("filesystem_permissions") || !init.at("filesystem_permissions").is_array())
        invalid("init", "filesystem_permissions must be an array");
    for (const auto& permission : init.at("filesystem_permissions"))
    {
        const auto path = absolute_path(permission, "path", "init");
        const auto access = required_text(permission, "access", "init");
        account_sandbox::filesystem_access mode;
        if (access == "read_only") mode = account_sandbox::filesystem_access::read_only;
        else if (access == "read_write") mode = account_sandbox::filesystem_access::read_write;
        else invalid("init", "Invalid filesystem permission mode");
        executor->runtime.filesystem_permissions.push_back({path, mode});
    }
    if (!init.contains("tool_definitions") || !init.at("tool_definitions").is_array())
        invalid("init", "tool_definitions must be an array");
    executor->definitions = init.at("tool_definitions");
    for (const auto& definition : executor->definitions)
    {
        if (!definition.is_object() || !definition.contains("function") ||
            !definition.at("function").is_object())
            invalid("init", "Invalid tool definition");
        const auto name = required_text(definition.at("function"), "name", "init");
        if (!executor->names.insert(name).second) invalid("init", "Duplicate tool name");
    }
    executor->timeout = require_timeout(init, "tool_result_timeout_ms");
    executor->handler = std::make_unique<native::ToolCallHandler>(
        port, executor->workspace, executor->runtime, executor->definitions, executor->timeout,
        std::stop_token{}, optional_text(init, "terminal_owner_id", "init"),
        optional_text(init, "conversation_id", "init"),
        optional_text(init, "terminal_delta_endpoint", "init"),
        optional_text(init, "terminal_delta_address", "init"), false);
    return executor;
}

nlohmann::json execute_tool_executor(ToolExecutor& executor, const nlohmann::json& call,
                                      bool trusted_unsandboxed)
{
    if (!call.is_object() || !call.contains("function") || !call.at("function").is_object())
        invalid("execute", "Expected canonical tool call");
    const auto id = required_text(call, "id", "execute");
    const auto name = required_text(call.at("function"), "name", "execute");
    if (!executor.names.contains(name)) invalid("execute", "Tool was not advertised by Session");
    if (!call.at("function").contains("arguments") ||
        !call.at("function").at("arguments").is_string())
        invalid("execute", "Tool arguments must be a JSON string");
    auto handled = executor.handler->execute(call, trusted_unsandboxed);
    if (handled.tool_call.at("id") != id || handled.result_message.at("tool_call_id") != id)
        invalid("execute", "Tool result changed its canonical call ID");
    return {{"tool_call", std::move(handled.tool_call)},
            {"result_message", std::move(handled.result_message)}};
}

nlohmann::json exchange_mcp_tool_executor(ToolExecutor&, const nlohmann::json& packet,
                                           const std::string& endpoint, const std::string& address,
                                           std::uint32_t timeout_ms)
{
    if (!packet.is_object()) invalid("mcp", "MCP request must be an object");
    const auto method = required_text(packet, "method", "mcp");
    if (method != "list" && method != "tools" && method != "call")
        invalid("mcp", "Unsupported MCP operation");
    if (endpoint.empty() || address.empty() || address.size() > 128)
        invalid("mcp", "MCP transport route is invalid");
    auto result = native::mcp_exchange(endpoint, address, packet, timeout_ms,
                                        std::stop_token{}, &message_hub::Client::connect);
    return {{"value", result.value ? *result.value : Json(nullptr)},
            {"error", result.error ? Json(*result.error) : Json(nullptr)}};
}

void finish_tool_executor(ToolExecutor& executor) { executor.handler->finish_worker(); }

void reconfigure_tool_executor(ToolExecutor& executor, const nlohmann::json& policy)
{
    constexpr const char* operation = "reconfigure";
    if (!policy.is_object()) invalid(operation, "Expected authoritative Session policy");
    // Rebuild policy from the original trusted runtime config, not from an
    // additive set of previous grants. This prevents stale or duplicate paths.
    auto next_runtime = native::load_runtime_requirements(executor.runtime_path);
    const auto network = required_text(policy, "network_access", operation);
    if (network == "none") next_runtime.network = account_sandbox::network_access::none;
    else if (network == "internet_client")
        next_runtime.network = account_sandbox::network_access::internet_client;
    else invalid(operation, "Invalid network access");
    if (std::find(next_runtime.allowed_network_access.begin(),
                  next_runtime.allowed_network_access.end(), next_runtime.network) ==
        next_runtime.allowed_network_access.end())
        invalid(operation, "Network access is not permitted by runtime config");
    for (const char* key : {"workspace_read_only", "host_loopback"})
        if (!policy.contains(key) || !policy.at(key).is_boolean())
            invalid(operation, std::string("Expected boolean: ") + key);
    next_runtime.workspace_read_only = policy.at("workspace_read_only").get<bool>();
    next_runtime.host_loopback = policy.at("host_loopback").get<bool>();
    if (!policy.contains("write_paths") || !policy.at("write_paths").is_array())
        invalid(operation, "write_paths must be an array");
    for (const auto& item : policy.at("write_paths"))
    {
        if (!item.is_string()) invalid(operation, "Invalid write path");
        const auto path = std::filesystem::u8path(item.get<std::string>());
        if (!path.is_absolute()) invalid(operation, "Write path is not absolute");
        next_runtime.write_paths.push_back(path);
    }
    if (!policy.contains("filesystem_permissions") || !policy.at("filesystem_permissions").is_array())
        invalid(operation, "filesystem_permissions must be an array");
    for (const auto& item : policy.at("filesystem_permissions"))
    {
        const auto path = absolute_path(item, "path", operation);
        const auto access = required_text(item, "access", operation);
        account_sandbox::filesystem_access mode;
        if (access == "read_only") mode = account_sandbox::filesystem_access::read_only;
        else if (access == "read_write") mode = account_sandbox::filesystem_access::read_write;
        else invalid(operation, "Invalid filesystem access mode");
        next_runtime.filesystem_permissions.push_back({path, mode});
    }
    if (!policy.contains("tool_definitions") || !policy.at("tool_definitions").is_array())
        invalid(operation, "tool_definitions must be an array");
    auto next_definitions = policy.at("tool_definitions");
    std::set<std::string> next_names;
    for (const auto& item : next_definitions)
    {
        if (!item.is_object() || !item.contains("function") || !item.at("function").is_object())
            invalid(operation, "Invalid tool definition");
        const auto name = required_text(item.at("function"), "name", operation);
        if (!next_names.insert(name).second) invalid(operation, "Duplicate tool name");
    }
    // End the ordinary sandboxed worker BEFORE its new policy is committed.
    // The handler and Terminal/Computer resident objects stay alive; their
    // references still point to these exact RuntimeRequirements and JSON slots.
    executor.handler->finish_worker();
    executor.runtime = std::move(next_runtime);
    executor.definitions = std::move(next_definitions);
    executor.names = std::move(next_names);
}
} // namespace tool_dispatcher

namespace
{
using Json = nlohmann::json;
using Error = tool_dispatcher::Error;

// A native Terminal emits lifecycle events on its own threads, even after a
// command's result was returned. Every stdout packet uses this one lock.
class Output final
{
    std::mutex mutex_;

public:
    static Output& instance()
    {
        static Output output;
        return output;
    }

    void send(const Json& packet)
    {
        const auto line = packet.dump();
        std::lock_guard guard(mutex_);
        std::cout << line << '\n' << std::flush;
        if (!std::cout)
            throw std::runtime_error("Unable to write tool dispatcher JSONL stdout");
    }
};

[[noreturn]] void invalid(const std::string& operation, const std::string& message)
{
    throw tool_dispatcher::ErrorException(Error{"tool_dispatcher", operation,
        "validation_error", message, {}, {}});
}

std::string required_text(const Json& packet, const char* key, const char* operation)
{
    if (!packet.contains(key) || !packet.at(key).is_string())
        invalid(operation, std::string("Expected string field: ") + key);
    auto value = packet.at(key).get<std::string>();
    if (value.empty() || value.find('\0') != std::string::npos)
        invalid(operation, std::string("Expected nonempty string without NUL: ") + key);
    return value;
}

std::filesystem::path path_field(const Json& packet, const char* key,
                                 const char* operation, bool optional = false)
{
    if (optional && (!packet.contains(key) || packet.at(key).is_null() ||
                     (packet.at(key).is_string() && packet.at(key).get<std::string>().empty())))
        return {};
    const auto raw = required_text(packet, key, operation);
    const auto path = std::filesystem::u8path(raw);
    if (!path.is_absolute())
        invalid(operation, std::string("Expected absolute path: ") + key);
    return path;
}

std::uint32_t timeout_field(const Json& packet, const char* key, const char* operation)
{
    if (!packet.contains(key) || !packet.at(key).is_number_unsigned())
        invalid(operation, std::string("Expected unsigned timeout: ") + key);
    const auto value = packet.at(key).get<std::uint64_t>();
    if (value == 0 || value > UINT32_MAX)
        invalid(operation, std::string("Timeout outside uint32 range: ") + key);
    return static_cast<std::uint32_t>(value);
}

std::string optional_text(const Json& packet, const char* key, const char* operation)
{
    if (!packet.contains(key) || packet.at(key).is_null()) return {};
    if (!packet.at(key).is_string())
        invalid(operation, std::string("Expected string field: ") + key);
    const auto value = packet.at(key).get<std::string>();
    if (value.find('\0') != std::string::npos)
        invalid(operation, std::string("String contains NUL: ") + key);
    return value;
}

std::string level_name(event_port::Level level)
{
    switch (level)
    {
        case event_port::Level::trace: return "trace";
        case event_port::Level::debug: return "debug";
        case event_port::Level::info: return "info";
        case event_port::Level::warning: return "warning";
        case event_port::Level::error: return "error";
        case event_port::Level::critical: return "critical";
    }
    return "info";
}

event_port::Result<event_port::EventPtr> emit_and_forward(event_port::Emit&& operation)
{
    Json references = Json::array();
    for (const auto& ref : operation.references)
        references.push_back({{"type", ref.type}, {"value", ref.value}});
    Json packet{{"version", 1}, {"operation", "event"},
                {"event", {{"package", operation.package},
                           {"level", level_name(operation.level)},
                           {"type", operation.type},
                           {"references", std::move(references)},
                           {"data", operation.data}}}};
    auto emitted = event_port::port(std::move(operation));
    if (!emitted) return emitted;
    try
    {
        Output::instance().send(packet);
    }
    catch (const std::exception& failure)
    {
        return event_port::Result<event_port::EventPtr>::failure(
            event_port::Error{"tool_dispatcher", "event_forward", "io_error",
                              failure.what(), {}, {}});
    }
    return emitted;
}

tool_dispatcher::native::EventPortCapabilities forwarding_port()
{
    using Port = tool_dispatcher::native::EventPortCapabilities;
    return {
        static_cast<decltype(Port::register_operation)>(&event_port::port),
        static_cast<decltype(Port::read_operation)>(&event_port::port),
        &emit_and_forward,
        static_cast<decltype(Port::close_operation)>(&event_port::port)};
}

std::set<std::string> validate_policy(const Json& policy, const char* operation)
{
    const auto network = required_text(policy, "network_access", operation);
    if (network != "none" && network != "internet_client")
        invalid(operation, "network_access must be none or internet_client");
    for (const auto* key : {"workspace_read_only", "host_loopback"})
        if (!policy.contains(key) || !policy.at(key).is_boolean())
            invalid(operation, std::string("Expected boolean field: ") + key);

    if (!policy.contains("write_paths") || !policy.at("write_paths").is_array())
        invalid(operation, "write_paths must be an array");
    for (const auto& raw : policy.at("write_paths"))
    {
        if (!raw.is_string() || raw.get<std::string>().empty())
            invalid(operation, "write_paths entries must be nonempty absolute paths");
        const auto path = std::filesystem::u8path(raw.get<std::string>());
        if (!path.is_absolute()) invalid(operation, "write_paths must be absolute");
    }
    if (!policy.contains("filesystem_permissions") || !policy.at("filesystem_permissions").is_array())
        invalid(operation, "filesystem_permissions must be an array");
    for (const auto& permission : policy.at("filesystem_permissions"))
    {
        if (!permission.is_object()) invalid(operation, "Invalid filesystem permission");
        (void)path_field(permission, "path", operation);
        const auto access = required_text(permission, "access", operation);
        if (access != "read_only" && access != "read_write")
            invalid(operation, "filesystem permission access must be read_only or read_write");
    }
    if (!policy.contains("tool_definitions") || !policy.at("tool_definitions").is_array())
        invalid(operation, "tool_definitions must be an array");
    std::set<std::string> names;
    for (const auto& definition : policy.at("tool_definitions"))
    {
        if (!definition.is_object() || !definition.contains("function") ||
            !definition.at("function").is_object())
            invalid(operation, "Tool definition must contain function object");
        const auto name = required_text(definition.at("function"), "name", operation);
        if (!names.insert(name).second)
            invalid(operation, "Duplicate tool definition: " + name);
    }
    return names;
}

class Resident final
{
    std::set<std::string> tool_names_;
    std::shared_ptr<tool_dispatcher::ToolExecutor> executor_;

public:
    explicit Resident(const Json& init)
    {
        const char* operation = "init";
        (void)path_field(init, "workspace_path", operation);
        (void)path_field(init, "runtime_path", operation);
        tool_names_ = validate_policy(init, operation);
        (void)timeout_field(init, "tool_result_timeout_ms", operation);
        (void)optional_text(init, "terminal_owner_id", operation);
        if (init.contains("terminal_log_directory") || init.contains("conversation_db_path"))
            invalid(operation, "Terminal log storage must not be provided over JSONL");
        (void)optional_text(init, "conversation_id", operation);
        (void)optional_text(init, "terminal_delta_endpoint", operation);
        (void)optional_text(init, "terminal_delta_address", operation);
        // Session's Public facade performs the native policy load and retains
        // the real ToolCallHandler; this process owns its serialized protocol.
        executor_ = tool_dispatcher::open_tool_executor(init, forwarding_port());
    }

    void reconfigure(const Json& request)
    {
        const char* operation = "reconfigure";
        Json policy = Json::object();
        // Pass exactly the supported policy fields to the Session facade.
        // The transport correlation ID is not policy and never reaches it.
        for (const auto* key : {"network_access", "workspace_read_only", "host_loopback",
                                "write_paths", "filesystem_permissions", "tool_definitions"})
        {
            if (!request.contains(key))
                invalid(operation, std::string("Missing policy field: ") + key);
            policy[key] = request.at(key);
        }
        auto names = validate_policy(policy, operation);
        // Keep the original executor and its resident Terminal/Computer owner.
        // Commit the local admission names only if native reconfiguration succeeds.
        tool_dispatcher::reconfigure_tool_executor(*executor_, policy);
        tool_names_.swap(names);
    }

    Json execute(const Json& request)
    {
        if (!request.contains("call") || !request.at("call").is_object())
            invalid("execute", "Canonical tool call must be an object");
        const auto& call = request.at("call");
        const auto call_id = required_text(call, "id", "execute");
        if (!call.contains("function") || !call.at("function").is_object())
            invalid("execute", "Canonical tool call must contain function object");
        const auto name = required_text(call.at("function"), "name", "execute");
        if (!tool_names_.contains(name))
            invalid("execute", "Tool was not advertised in init tool_definitions: " + name);
        if (!call.at("function").contains("arguments") ||
            !call.at("function").at("arguments").is_string())
            invalid("execute", "Canonical tool call arguments must be a JSON string");
        if (!request.contains("trusted_unsandboxed") || !request.at("trusted_unsandboxed").is_boolean())
            invalid("execute", "trusted_unsandboxed must be boolean");
        const auto handled = tool_dispatcher::execute_tool_executor(
            *executor_, call, request.at("trusted_unsandboxed").get<bool>());
        if (handled.at("tool_call").at("id") != call_id ||
            handled.at("result_message").at("tool_call_id") != call_id)
            invalid("execute", "Native tool result changed original call ID");
        return handled;
    }

    Json mcp(const Json& request)
    {
        if (!request.contains("request") || !request.at("request").is_object())
            invalid("mcp", "MCP request must be an object");
        Json packet = request.at("request");
        const auto method = required_text(packet, "method", "mcp");
        if (method != "list" && method != "tools" && method != "call")
            invalid("mcp", "Unsupported MCP method");
        const auto endpoint = required_text(request, "mcp_endpoint", "mcp");
        const auto address = required_text(request, "mcp_address", "mcp");
        const auto timeout = timeout_field(request, "timeout_ms", "mcp");
        return tool_dispatcher::exchange_mcp_tool_executor(
            *executor_, packet, endpoint, address, timeout);
    }

    void finish() { tool_dispatcher::finish_tool_executor(*executor_); }
};

Error caught_error(const std::string& operation)
{
    try { std::rethrow_exception(std::current_exception()); }
    catch (const tool_dispatcher::ErrorException& failure) { return failure.error(); }
    catch (const std::filesystem::filesystem_error& failure)
    {
        return {"tool_dispatcher", operation, "system_error", failure.what(),
            {{{"code", failure.code().value()}, {"category", failure.code().category().name()},
              {"path1", failure.path1().string()}, {"path2", failure.path2().string()}}}, {}};
    }
    catch (const std::system_error& failure)
    {
        return {"tool_dispatcher", operation, "system_error", failure.what(),
            {{{"code", failure.code().value()}, {"category", failure.code().category().name()}}}, {}};
    }
    catch (const Json::exception& failure)
    {
        return {"tool_dispatcher", operation, "json_error", failure.what(),
            {{{"id", failure.id}}}, {}};
    }
    catch (const std::exception& failure)
    {
        return {"tool_dispatcher", operation, "exception", failure.what(), {}, {}};
    }
    catch (...) { return {"tool_dispatcher", operation, "exception", "Unknown native exception", {}, {}}; }
}

int run()
{
    std::unique_ptr<Resident> resident;
    std::string line;
    while (std::getline(std::cin, line))
    {
        Json id = nullptr;
        std::string operation = "error";
        try
        {
            const auto request = Json::parse(line);
            if (!request.is_object()) invalid("read", "Request must be a JSON object");
            if (request.contains("id")) id = request.at("id");
            operation = required_text(request, "operation", "read");
            if (!request.contains("version") || request.at("version") != 1)
                invalid(operation, "Expected protocol version 1");
            if (operation == "init")
            {
                if (resident) invalid(operation, "Dispatcher is already initialized");
                resident = std::make_unique<Resident>(request);
                Output::instance().send({{"version", 1}, {"operation", "ready"}, {"error", nullptr}});
                continue;
            }
            if (!resident) invalid(operation, "Dispatcher requires init first");
            if (operation == "close")
            {
                resident.reset();
                Json response{{"version", 1}, {"operation", "closed"}, {"error", nullptr}};
                if (id.is_string()) response["id"] = id;
                Output::instance().send(response);
                return 0;
            }
            if (operation == "finish")
            {
                resident->finish();
                Json response{{"version", 1}, {"operation", "finished"}, {"error", nullptr}};
                if (id.is_string()) response["id"] = id;
                Output::instance().send(response);
                continue;
            }
            if (operation != "execute" && operation != "mcp" && operation != "reconfigure")
                invalid(operation, "Unknown dispatcher operation");
            if (!id.is_string() || id.get<std::string>().empty())
                invalid(operation, "execute/mcp/reconfigure id must be a nonempty correlation string");
            if (operation == "reconfigure")
            {
                resident->reconfigure(request);
                Output::instance().send({{"version", 1}, {"id", id},
                                          {"operation", "reconfigured"}, {"error", nullptr}});
                continue;
            }
            Json result = operation == "execute" ? resident->execute(request) : resident->mcp(request);
            Output::instance().send({{"version", 1}, {"id", id}, {"result", std::move(result)},
                                      {"error", nullptr}});
        }
        catch (...)
        {
            const auto reply_operation = operation == "init" ? "ready" :
                operation == "finish" ? "finished" :
                operation == "close" ? "closed" :
                operation == "reconfigure" ? "reconfigured" : operation;
            Json failure{{"version", 1}, {"operation", reply_operation}, {"error", caught_error(operation)}};
            if (operation == "execute" || operation == "mcp")
            {
                failure["id"] = id;
                failure["result"] = nullptr;
            }
            else if (!id.is_null()) failure["id"] = id;
            try { Output::instance().send(failure); }
            catch (...) { return 1; }
        }
    }
    // On pipe EOF destroy resident terminal/computer workers before exit.
    resident.reset();
    return 0;
}
} // namespace

int main()
{
    try { return run(); }
    catch (...) {
        try {
            Output::instance().send({{"version", 1}, {"operation", "fatal"},
                {"error", caught_error("run")}});
        } catch (...) { return 1; }
        return 1;
    }
}
