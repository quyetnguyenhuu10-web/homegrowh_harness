#include <mcp_runtime>
#include "run.public.h"
#include <message_hub/message_hub.h>
#include <condition_variable>
#include <deque>
#include <iostream>
#include <thread>
#include <type_traits>

namespace mcp_runtime {
namespace {
using namespace detail;
Json diagnostic(const message_hub::DataValue& input) {
    return std::visit([](const auto& value) -> Json {
        using T = std::decay_t<decltype(value)>;
        if constexpr (std::is_same_v<T, message_hub::DataValue::Object>) {
            auto result = Json::object(); for (const auto& [key, item] : value) result[key] = diagnostic(item); return result;
        } else if constexpr (std::is_same_v<T, message_hub::DataValue::Array>) {
            auto result = Json::array(); for (const auto& item : value) result.push_back(diagnostic(item)); return result;
        } else if constexpr (std::is_same_v<T, message_hub::Bytes>) return Json::binary(value);
        else return value;
    }, input.value);
}
Error hub_error(const message_hub::Error& input) {
    auto data = Json::array(); for (const auto& item : input.data) data.push_back(diagnostic(item));
    std::vector<Error> causes; for (const auto& cause : input.causes) causes.push_back(hub_error(cause));
    return {input.source, input.operation, input.type, input.message, std::move(data), std::move(causes)};
}
struct Failure { Error error; };
template<class T> T require(message_hub::Result<T> input) {
    if (!input.ok()) throw Failure{hub_error(*input.error)};
    return std::move(*input.value);
}
Error exception(const std::string& operation) {
    try { throw; }
    catch (const Failure& failure) { return failure.error; }
    catch (const nlohmann::json::exception& failure) { return {"mcp_runtime", operation, "protocol_error", failure.what(), {{{"json_exception_id", failure.id}}}, {}}; }
    catch (const std::exception& failure) { return {"mcp_runtime", operation, "exception", failure.what(), {}, {}}; }
    catch (...) { return {"mcp_runtime", operation, "exception", "Unknown native MCP failure", {}, {}}; }
}
}
int run(int argc, char** argv) {
    if (argc != 6 && argc != 7) {
        std::cerr << Json(Error{"mcp_runtime", "arguments", "validation_error",
            "Expected endpoint, commands address, events address, instance identity and worker count", {}, {}}).dump() << '\n';
        return 2;
    }
    try {
        const std::string endpoint = argv[1], address = argv[2], events = argv[3];
        const auto workers = std::stoul(argv[5]);
        if (workers < 1 || workers > 32 || address.empty() || address.size() > 128 || events.empty() || events.size() > 128)
            throw Failure{{"mcp_runtime", "arguments", "validation_error", "Invalid MCP Hub address or worker count", {}, {}}};
        auto hub = require(message_hub::Client::connect(endpoint));
        const auto handle = require(hub->register_address(address));
        State state; state.identity = argv[4];
        if (argc == 7) {
            state.sandbox_policy = Json::parse(argv[6]);
            if (!state.sandbox_policy.is_object() || !state.sandbox_policy.contains("workspace")
                || !state.sandbox_policy.contains("read_execute_roots") || !state.sandbox_policy.contains("network"))
                throw Failure{{"mcp_runtime", "sandbox_policy", "validation_error", "Invalid Host-owned MCP sandbox policy", {}, {}}};
        }
        const auto send = [&](const std::string& destination, const Json& packet) {
            const auto bytes = packet.dump();
            return require(hub->send(destination, std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size()), address));
        };
        const auto publish = [&](const Json& request, const Result& result) {
            send(request.at("reply_address"), {{"version", 1}, {"id", request.at("id")},
                {"result", {{"value", result.value ? *result.value : Json(nullptr)}, {"error", result.error ? Json(*result.error) : Json(nullptr)}}}});
            if (result.error) send(events, {{"version", 1}, {"event", {{"type", "error"},
                {"error", *result.error}, {"conversation_id", request.value("conversation_id", std::string{})}}}});
            if (request.contains("server_id")) {
                std::shared_ptr<Server> server;
                { std::lock_guard lock(state.mutex); const auto found = state.servers.find(request.at("server_id")); if (found != state.servers.end()) server = found->second; }
                if (server) send(events, {{"version", 1}, {"event", {{"type", "state"}, {"server", status(*server)}}}});
            }
        };
        const auto execute = [&](const Json& request) -> Result {
            try {
                const auto method = request.at("method").get<std::string>();
                if (state.closing.stop_requested()) return Result::failure({"mcp_runtime", method, "cancelled", "MCP runtime is closing", {}, {}});
                if (method == "connect" || method == "disconnect" || method == "list") return connection(state, request);
                if (method != "tools" && method != "call") return Result::failure({"mcp_runtime", method, "validation_error", "Unknown MCP service operation", {}, {}});
                std::shared_ptr<Server> server;
                {
                    std::lock_guard lock(state.mutex);
                    const auto found = state.servers.find(request.at("server_id").get<std::string>());
                    if (found != state.servers.end()) server = found->second;
                }
                if (!server) return Result::failure({"mcp_runtime", method, "not_connected", "MCP is not connected", {{{"server_id", request.at("server_id")}}}, {}});
                return rpc(*server, request);
            } catch (...) { return Result::failure(exception("request")); }
        };
        std::mutex mutex;
        std::condition_variable wake;
        std::deque<Json> queue;
        bool stopping = false;
        std::vector<std::jthread> pool;
        struct StopWorkers {
            State& state; std::mutex& mutex; std::condition_variable& wake; bool& stopping;
            ~StopWorkers() { state.closing.request_stop(); { std::lock_guard lock(mutex); stopping = true; } wake.notify_all(); }
        } stop_workers{state, mutex, wake, stopping};
        for (std::size_t index = 0; index < workers; ++index) pool.emplace_back([&] {
            for (;;) {
                Json request;
                { std::unique_lock lock(mutex); wake.wait(lock, [&] { return stopping || !queue.empty(); });
                    if (queue.empty()) return; request = std::move(queue.front()); queue.pop_front(); }
                const auto result = execute(request);
                try { publish(request, result); }
                catch (...) { std::cerr << Json(exception("publish")).dump() << '\n'; }
            }
        });
        Json shutdown;
        std::optional<Error> failure;
        send(events, {{"version", 1}, {"event", {{"type", "ready"}, {"address", address}}}});
        try {
            for (;;) {
                const auto message = require(hub->receive(handle));
                if (message.kind == message_hub::MessageKind::receipt) continue;
                auto request = Json::parse(message.payload.begin(), message.payload.end());
                if (!request.is_object() || request.value("version", 0) != 1 || !request.contains("id")
                    || !request["id"].is_string() || !request.contains("reply_address") || !request["reply_address"].is_string()
                    || request["reply_address"].get_ref<const std::string&>().empty() || !request.contains("method") || !request["method"].is_string())
                    throw Failure{{"mcp_runtime", "receive", "protocol_error", "Invalid MCP service envelope", {}, {}}};
                if (request["method"] == "shutdown") { shutdown = std::move(request); break; }
                if (request["method"] == "list") { publish(request, execute(request)); continue; }
                bool full;
                { std::lock_guard lock(mutex); full = queue.size() >= 256; if (!full) queue.push_back(request); }
                if (full) publish(request, Result::failure({"mcp_runtime", "enqueue", "overloaded", "MCP operation queue is full", {}, {}}));
                else wake.notify_one();
            }
        } catch (...) { failure = exception("receive"); }
        state.closing.request_stop();
        { std::lock_guard lock(mutex); stopping = true; }
        wake.notify_all(); pool.clear();
        std::vector<Error> errors;
        if (failure) errors.push_back(std::move(*failure));
        for (const auto& [id, server] : state.servers) {
            server->ready = false;
            auto closed = server->connection.disconnect();
            if (!closed) errors.push_back(std::move(*closed.error));
        }
        Result closed = errors.empty() ? Result::success(true) : Result::failure({"mcp_runtime", "shutdown", "dependency_error", "MCP shutdown failed", {}, std::move(errors)});
        if (!shutdown.is_null()) publish(shutdown, closed);
        else if (closed.error) std::cerr << Json(*closed.error).dump() << '\n';
        return closed ? 0 : 1;
    } catch (...) { std::cerr << Json(exception("run")).dump() << '\n'; return 1; }
}
}
