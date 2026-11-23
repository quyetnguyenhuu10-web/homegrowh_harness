#include <tool/native_tool_executor.h>
#include <tool/process_request.h>
#include <tool/handled_tool_call.shared_leaf.h>
#include <session/runtime_requirements.h>
#include <error/error.shared_leaf.h>

#include <algorithm>
#include <chrono>
#include <future>
#include <iostream>
#include <limits>
#include <mutex>
#include <thread>
#include <utility>

namespace
{
using namespace sessions_v2;
using namespace sessions_v2::detail;
using Json = nlohmann::json;
constexpr auto transport_package = "session_tool_executor_v2.transport";

[[noreturn]] void invalid(const std::string& operation, const std::string& message, Json::array_t data = {})
{
    throw ErrorException(Error{"session_tool_executor_v2", operation, "validation_error", message,
                               std::move(data), {}});
}

std::filesystem::path absolute_path(const Json& value)
{
    const auto& text = value.get_ref<const std::string&>();
    auto path = std::filesystem::u8path(text);
    if (!path.is_absolute() || text.find('\0') != std::string::npos)
        invalid("policy", "Executor requires a trusted absolute path");
    return path;
}

void read_filesystem_policy(RuntimeRequirements& runtime, const Json& policy)
{
    runtime.workspace_read_only = policy.at("workspace_read_only").get<bool>();
    runtime.write_paths.clear();
    runtime.filesystem_permissions.clear();
    for (const auto& path : policy.at("write_paths").get<std::vector<Json>>())
        runtime.write_paths.push_back(absolute_path(path));
    for (const auto& permission : policy.at("filesystem_permissions").get<std::vector<Json>>())
    {
        const auto access = permission.at("access").get<std::string>();
        if (access != "read_only" && access != "read_write")
            invalid("policy", "Unknown filesystem permission", {{{"access", access}}});
        runtime.filesystem_permissions.push_back({absolute_path(permission.at("path")),
            access == "read_only" ? account_sandbox::filesystem_access::read_only
                                  : account_sandbox::filesystem_access::read_write});
    }
}

RuntimeRequirements load_policy(const Json& policy)
{
    auto runtime = load_runtime_requirements(absolute_path(policy.at("runtime_path")));
    const auto network = policy.at("network_access").get<std::string>();
    if (network == "none")
        runtime.network = account_sandbox::network_access::none;
    else if (network == "internet_client")
        runtime.network = account_sandbox::network_access::internet_client;
    else
        invalid("policy", "Unknown network policy", {{{"network_access", network}}});
    if (std::find(runtime.allowed_network_access.begin(), runtime.allowed_network_access.end(), runtime.network) ==
        runtime.allowed_network_access.end())
        invalid("policy", "Selected network policy is disabled by the runtime configuration");
    runtime.host_loopback = policy.at("host_loopback").get<bool>();
    read_filesystem_policy(runtime, policy);
    return runtime;
}

EventPortCapabilities native_events()
{
    return {
        static_cast<decltype(EventPortCapabilities::register_operation)>(&event_port::port),
        static_cast<decltype(EventPortCapabilities::read_operation)>(&event_port::port),
        static_cast<decltype(EventPortCapabilities::emit_operation)>(&event_port::port),
        static_cast<decltype(EventPortCapabilities::close_operation)>(&event_port::port)};
}

void check_call(const Json& definitions, const Json& call)
{
    const auto& function = call.at("function");
    const auto id = call.at("id").get<std::string>();
    const auto name = function.at("name").get<std::string>();
    if (id.empty() || name.empty() || !function.at("arguments").is_string())
        invalid("execute", "Missing canonical tool call identity");
    if (std::none_of(definitions.begin(), definitions.end(), [&](const Json& definition)
        { return definition.at("function").at("name") == name; }))
        invalid("execute", "Tool is absent from the trusted execution catalog", {{{"tool", name}}});
}

Json read_packet(const std::string& line)
{
    if (line.size() > 16 * 1024 * 1024)
        invalid("packet", "Native execution packet exceeds the frame limit");
    auto packet = Json::parse(line);
    if (!packet.is_object() || packet.at("version") != 1 || !packet.at("operation").is_string())
        invalid("packet", "Unsupported native execution packet");
    return packet;
}
} // namespace

int main()
{
    std::mutex output_mutex;
    const auto send = [&](Json body)
    {
        body["version"] = 1;
        const auto line = body.dump();
        std::lock_guard lock(output_mutex);
        std::cout << line << '\n' << std::flush;
    };
    std::string line;
    try
    {
        if (!std::getline(std::cin, line))
            return 0;
        const auto init = read_packet(line);
        if (init.at("operation") != "init")
            invalid("init", "The first packet must initialize the native executor");
        const auto& policy = init.at("policy");
        auto runtime = load_policy(policy);
        const auto workspace = absolute_path(policy.at("workspace_path"));
        const auto& definitions = policy.at("tool_definitions");
        if (!definitions.is_array())
            invalid("policy", "Missing the trusted native execution catalog");
        const auto timeout = policy.at("tool_result_timeout_ms").get<std::int64_t>();
        if (timeout < 1 || timeout > (std::numeric_limits<std::uint32_t>::max)())
            invalid("policy", "Invalid executor timeout");
        const auto owner = policy.value("terminal_owner_id", std::string{});
        const auto conversation = policy.value("conversation_id", std::string{});
        if (!owner.empty() && (owner != conversation || owner.find_first_not_of(
                "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != std::string::npos))
            invalid("policy", "Terminal owner must match the conversation identity");
        const auto database = policy.contains("conversation_db_path")
            ? absolute_path(policy.at("conversation_db_path")) : std::filesystem::path{};
        const auto delta_endpoint = policy.value("terminal_delta_endpoint", std::string{});
        const auto delta_address = policy.value("terminal_delta_address", std::string{});
        const auto port = native_events();
        std::stop_source stop;
        const auto make_executor = [&]
        {
            return std::make_unique<NativeToolExecutor>(port, workspace, runtime, definitions,
                static_cast<std::uint32_t>(timeout), stop.get_token(), owner, database,
                conversation, delta_endpoint, delta_address);
        };
        auto executor = make_executor();
        auto batch = make_executor();
        auto registration = checked_port(port, event_port::Register{"", {}});
        const auto reply = [&](Json packet)
        {
            checked_port(port, event_port::Emit{transport_package, event_port::Level::info,
                "reply", {}, std::move(packet)});
        };
        std::jthread events([&]
        {
            for (;;)
            {
                auto next = port.read_operation(event_port::Read{registration});
                if (next.error)
                    return;
                const auto& event = **next.value;
                if (event.package == transport_package)
                {
                    send(event.data);
                    continue;
                }
                auto references = Json::array();
                for (const auto& [type, value] : event.references)
                    references.push_back({{"type", type}, {"value", value}});
                send({{"operation", "event"}, {"event", {{"source", event.package},
                    {"type", event.type}, {"level", static_cast<int>(event.level)},
                    {"references", std::move(references)}, {"data", event.data}}}});
            }
        });
        std::vector<std::future<void>> active;
        std::mutex ordinary_lane, batch_lane;
        const auto execute = [&](const Json& id, NativeToolExecutor& worker, const Json& call,
                                 bool permit, bool isolated)
        {
            try
            {
                auto handled = worker.execute(call, permit);
                if (isolated)
                    worker.finish_worker();
                reply({{"operation", "executed"}, {"id", id}, {"value", {{"tool_call", std::move(handled.tool_call)},
                    {"result_message", std::move(handled.result_message)}}}, {"error", nullptr}});
            }
            catch (...)
            {
                reply({{"operation", "executed"}, {"id", id}, {"value", nullptr},
                    {"error", exception_error("execute", std::current_exception())}});
            }
        };
        auto exit = 0;
        try
        {
            send({{"operation", "ready"}, {"error", nullptr}});
            while (std::getline(std::cin, line))
            {
                Json id;
                try
                {
                    auto packet = read_packet(line);
                    id = packet.at("id");
                    if (!id.is_string() || id.get_ref<const std::string&>().empty())
                        invalid("packet", "Native execution packet requires a correlation ID");
                    const auto operation = packet.at("operation").get<std::string>();
                    if (operation == "close")
                    {
                        stop.request_stop();
                        active.clear();
                        batch.reset();
                        executor.reset();
                        send({{"operation", "closed"}, {"id", id}, {"error", nullptr}});
                        break;
                    }
                    if (operation == "finish")
                    {
                        std::lock_guard lock(ordinary_lane);
                        executor->finish_worker();
                        reply({{"operation", "finished"}, {"id", id}, {"value", true}, {"error", nullptr}});
                        continue;
                    }
                    if (operation == "grant")
                    {
                        auto updated = runtime;
                        read_filesystem_policy(updated, packet);
                        // Validate the complete next-launch PSEC policy before
                        // changing any live executor state or acknowledging it.
                        (void)process_request(workspace, updated, updated.tool_runtime_executable,
                            workspace, updated.tool_runtime_arguments, std::string{},
                            &account_sandbox::configure_filesystem_permissions);
                        // Both lanes can retain a sandboxed ToolWorker across
                        // calls. Join all in-flight requests and finish both
                        // workers before adopting the new policy. Terminal and
                        // Computer residents retain their own existing leases.
                        active.clear();
                        std::scoped_lock lanes(ordinary_lane, batch_lane);
                        executor->finish_worker();
                        batch->finish_worker();
                        runtime = std::move(updated);
                        reply({{"operation", "granted"}, {"id", id}, {"value", true}, {"error", nullptr}});
                        continue;
                    }
                    if (operation != "execute")
                        invalid("packet", "Unknown native execution operation", {{{"operation", operation}}});
                    const auto lane = packet.at("lane").get<std::string>();
                    const auto& call = packet.at("call");
                    check_call(definitions, call);
                    const auto permit = packet.at("trusted_unsandboxed").get<bool>();
                    if (lane != "ordinary" && lane != "batch" && (lane != "isolated" || permit))
                        invalid("execute", "Unknown or unauthorized native execution lane");
                    std::erase_if(active, [](const auto& pending)
                    { return pending.wait_for(std::chrono::seconds(0)) == std::future_status::ready; });
                    if (active.size() >= 8)
                        invalid("execute", "Native execution capacity exhausted");
                    active.push_back(std::async(std::launch::async, [&, id, call, lane, permit]
                    {
                        if (lane == "isolated")
                        {
                            auto worker = make_executor();
                            execute(id, *worker, call, false, true);
                        }
                        else
                        {
                            std::lock_guard lock(lane == "ordinary" ? ordinary_lane : batch_lane);
                            execute(id, lane == "ordinary" ? *executor : *batch, call, permit, false);
                        }
                    }));
                }
                catch (...)
                {
                    reply({{"operation", "failed"}, {"id", id}, {"value", nullptr},
                        {"error", exception_error("tool_executor_request", std::current_exception())}});
                }
            }
        }
        catch (...)
        {
            exit = 1;
        }
        stop.request_stop();
        active.clear();
        batch.reset();
        executor.reset();
        (void)port.close_operation(event_port::Close{registration});
        events.join();
        return exit;
    }
    catch (...)
    {
        send({{"operation", "ready"}, {"error", exception_error("tool_executor_init", std::current_exception())}});
        return 1;
    }
}
