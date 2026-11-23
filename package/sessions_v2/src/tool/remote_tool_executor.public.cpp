#include "remote_tool_executor.h"
#include "handled_tool_call.shared_leaf.h"
#include <session/runtime_requirements.shared_leaf.h>
#include <error/error.shared_leaf.h>
#include <message_hub/message_hub.h>

#include <atomic>
#include <type_traits>
#include <Windows.h>

namespace sessions_v2::detail
{
namespace
{
using Json = nlohmann::json;

Json diagnostic(const message_hub::DataValue& value)
{
    return std::visit([](const auto& item) -> Json
    {
        using T = std::decay_t<decltype(item)>;
        if constexpr (std::is_same_v<T, message_hub::DataValue::Object>)
        {
            auto body = Json::object();
            for (const auto& [key, field] : item)
                body[key] = diagnostic(field);
            return body;
        }
        else if constexpr (std::is_same_v<T, message_hub::DataValue::Array>)
        {
            auto body = Json::array();
            for (const auto& field : item)
                body.push_back(diagnostic(field));
            return body;
        }
        else if constexpr (std::is_same_v<T, message_hub::Bytes>)
            return Json::binary(item);
        else
            return item;
    }, value.value);
}

Error from_hub(const message_hub::Error& input)
{
    Error error{input.source, input.operation, input.type, input.message, {}, {}};
    for (const auto& item : input.data)
        error.data.push_back(diagnostic(item));
    for (const auto& cause : input.causes)
        error.causes.push_back(from_hub(cause));
    return error;
}

Error from_wire(const Json& value)
{
    Error error{value.at("source"), value.at("operation"), value.at("type"), value.at("message"),
                value.at("data").get<Json::array_t>(), {}};
    if (value.size() != 6 || !value.at("causes").is_array())
        throw std::invalid_argument("Invalid executor HHError");
    for (const auto& cause : value.at("causes"))
        error.causes.push_back(from_wire(cause));
    return error;
}

[[noreturn]] void fail(std::string type, std::string message, Json::array_t data = {})
{
    throw ErrorException(Error{"sessions_v2", "tool_execution", std::move(type),
                               std::move(message), std::move(data), {}});
}

template <class T> T checked(message_hub::Result<T> result)
{
    if (result.error)
        throw ErrorException(from_hub(*result.error));
    return std::move(*result.value);
}
} // namespace

Json RemoteToolExecutor::exchange(Json request)
{
    if (cancelled_.stop_requested())
        fail("cancelled", "Session cancelled before tool execution");
    static std::atomic<std::uint64_t> sequence{1};
    const auto id = "tool.reply." + std::to_string(GetCurrentProcessId()) + "." +
                    std::to_string(sequence.fetch_add(1));
    auto channel = checked(message_hub::Client::connect(runtime_.tool_executor_endpoint));
    const auto inbox = checked(channel->register_address(id));
    const std::stop_callback stop(cancelled_, [&] { (void)channel->unregister(inbox); });
    request["version"] = 1;
    request["id"] = id;
    const auto text = request.dump();
    const auto message_id = checked(channel->send(runtime_.tool_executor_address,
        std::span(reinterpret_cast<const std::uint8_t*>(text.data()), text.size()), id));
    for (;;)
    {
        auto received = channel->receive(inbox);
        if (cancelled_.stop_requested())
            fail("cancelled", "Session cancelled during native tool execution");
        const auto message = checked(std::move(received));
        if (message.kind == message_hub::MessageKind::receipt)
        {
            if (message.message_id == message_id && (message.status == "failed" || message.status == "unconfirmed"))
                fail("dependency_error", "Workspace did not receive the tool request", {{{"status", message.status}}});
            continue;
        }
        auto packet = Json::parse(message.payload.begin(), message.payload.end());
        if (packet.at("version") != 1 || packet.at("id") != id)
            fail("protocol_error", "Native execution acknowledgment changed identity");
        for (const auto& event : packet.at("events"))
        {
            event_port::References references;
            for (const auto& ref : event.at("references"))
                references.emplace_back(ref.at("type").get<std::string>(), ref.at("value").get<std::string>());
            checked_port(port_, event_port::Emit{event.at("source"), event.at("level").get<event_port::Level>(),
                event.at("type"), std::move(references), event.at("data")});
        }
        if (packet.at("operation") == "event")
            continue;
        if (!packet.at("error").is_null())
            throw ErrorException(from_wire(packet.at("error")));
        return std::move(packet.at("value"));
    }
}

HandledToolCall RemoteToolExecutor::execute(const Json& call,
                                             std::uint64_t turn_id, std::uint64_t tool_index)
{
    // Only Chat's executor owner may authorize sandbox:false for this call.
    // These two native identities are metadata for the Root-local IPC bridge;
    // they never modify Tool Result, EventPort or the model-facing DSL.
    Json request{{"operation", "execute"}, {"lane", lane_}, {"call", call}};
    if (turn_id != 0)
    {
        request["turn_id"] = std::to_string(turn_id);
        request["tool_index"] = std::to_string(tool_index);
    }
    auto packet = exchange(std::move(request));
    const auto& message = packet.at("result_message");
    const auto& canonical = packet.at("tool_call");
    if (canonical.at("id") != call.at("id") ||
        canonical.at("function").at("name") != call.at("function").at("name") || message.at("role") != "tool" ||
        message.at("tool_call_id") != call.at("id") || !message.contains("content"))
        fail("protocol_error", "Native execution result changed the approved tool call");
    return {std::move(packet.at("tool_call")), std::move(packet.at("result_message"))};
}

void RemoteToolExecutor::finish_worker()
{
    if (lane_ == "ordinary")
        (void)exchange({{"operation", "finish"}});
}

} // namespace sessions_v2::detail
