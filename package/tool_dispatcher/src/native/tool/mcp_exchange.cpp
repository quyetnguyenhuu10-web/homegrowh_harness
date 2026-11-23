#include "mcp_exchange.h"
#include <message_hub/message_hub.h>
#include <Windows.h>
#include <atomic>
#include <chrono>
#include <limits>
#include <type_traits>

namespace tool_dispatcher::native
{
namespace
{
using Json = nlohmann::json;
Json diagnostic(const message_hub::DataValue& input)
{
    return std::visit(
        [](const auto& value) -> Json
        {
            using T = std::decay_t<decltype(value)>;
            if constexpr (std::is_same_v<T, message_hub::DataValue::Object>)
            {
                auto output = Json::object();
                for (const auto& [key, item] : value)
                    output[key] = diagnostic(item);
                return output;
            }
            else if constexpr (std::is_same_v<T, message_hub::DataValue::Array>)
            {
                auto output = Json::array();
                for (const auto& item : value)
                    output.push_back(diagnostic(item));
                return output;
            }
            else if constexpr (std::is_same_v<T, message_hub::Bytes>)
                return Json::binary(value);
            else
                return value;
        },
        input.value);
}
Error hub_error(const message_hub::Error& input)
{
    auto data = Json::array();
    for (const auto& item : input.data)
        data.push_back(diagnostic(item));
    std::vector<Error> causes;
    for (const auto& cause : input.causes)
        causes.push_back(hub_error(cause));
    return {input.source, input.operation, input.type, input.message, std::move(data), std::move(causes)};
}
Error wire_error(const Json& input)
{
    if (!input.is_object() || input.size() != 6 || !input.contains("source") ||
        !input["source"].is_string() || !input.contains("operation") || !input["operation"].is_string() ||
        !input.contains("type") || !input["type"].is_string() || !input.contains("message") ||
        !input["message"].is_string() || !input.contains("data") || !input["data"].is_array() ||
        !input.contains("causes") || !input["causes"].is_array())
        throw Json::type_error::create(302, "MCP error must preserve the six-field HHError schema", &input);
    std::vector<Error> causes;
    for (const auto& cause : input.at("causes"))
        causes.push_back(wire_error(cause));
    return {input.at("source"),
            input.at("operation"),
            input.at("type"),
            input.at("message"),
            input.at("data").get<Json::array_t>(),
            std::move(causes)};
}
} // namespace
Result<Json> mcp_exchange(const std::string& endpoint, const std::string& address, Json request,
                          std::uint32_t timeout_ms, std::stop_token cancelled, McpHubConnector connect)
{
    if (!connect)
        return Result<Json>::failure(Error{"tool_dispatcher", "mcp_connect", "dependency_error",
                                           "MCP Hub connector was not supplied", {}, {}});
    static std::atomic<std::uint64_t> sequence{1};
    const auto id =
        "mcp." + std::to_string(GetCurrentProcessId()) + "." + std::to_string(sequence.fetch_add(1));
    auto opened = connect(endpoint);
    if (!opened.ok())
        return Result<Json>::failure(hub_error(*opened.error));
    auto client = std::move(*opened.value);
    const auto reply = id + ".reply";
    auto registered = client->register_address(reply);
    if (!registered.ok())
        return Result<Json>::failure(hub_error(*registered.error));
    request["version"] = 1;
    request["id"] = id;
    request["reply_address"] = reply;
    const auto bytes = request.dump();
    auto sent = client->send(
        address,
        std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size()),
        reply);
    if (!sent.ok())
        return Result<Json>::failure(hub_error(*sent.error));
    const bool unlimited = timeout_ms == (std::numeric_limits<std::uint32_t>::max)();
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    while (!cancelled.stop_requested() && (unlimited || std::chrono::steady_clock::now() < deadline))
    {
        const auto received = client->receive(*registered.value, 100);
        if (!received.ok())
        {
            if (received.error->type == "timeout")
                continue;
            return Result<Json>::failure(hub_error(*received.error));
        }
        if (received.value->kind == message_hub::MessageKind::receipt)
        {
            if (received.value->message_id == *sent.value && received.value->status != "accepted" &&
                received.value->status != "delivered")
                return Result<Json>::failure(
                    Error{"tool_dispatcher",
                          "mcp_delivery",
                          "dependency_error",
                          "MCP request delivery failed",
                          {{{"status", received.value->status}, {"message_id", *sent.value}}},
                          {}});
            continue;
        }
        try
        {
            const auto packet = Json::parse(received.value->payload.begin(), received.value->payload.end());
            if (packet.at("version") != 1 || packet.at("id") != id || !packet.at("result").is_object())
                return Result<Json>::failure(Error{"tool_dispatcher",
                                                   "mcp_exchange",
                                                   "protocol_error",
                                                   "MCP response identity is invalid",
                                                   {packet},
                                                   {}});
            const auto& result = packet.at("result");
            if (!result.at("error").is_null())
            {
                if (!result.at("value").is_null())
                    return Result<Json>::failure(Error{"tool_dispatcher",
                                                       "mcp_exchange",
                                                       "protocol_error",
                                                       "MCP returned both value and error",
                                                       {packet},
                                                       {}});
                return Result<Json>::failure(wire_error(result.at("error")));
            }
            return Result<Json>::success(Json(result.at("value")));
        }
        catch (const Json::exception& failure)
        {
            return Result<Json>::failure(Error{
                "tool_dispatcher",
                "mcp_exchange",
                "protocol_error",
                failure.what(),
                {{{"json_exception_id", failure.id},
                  {"payload", std::string(received.value->payload.begin(), received.value->payload.end())}}},
                {}});
        }
    }
    return Result<Json>::failure(
        Error{"tool_dispatcher",
              "mcp_exchange",
              cancelled.stop_requested() ? "cancelled" : "timeout",
              cancelled.stop_requested() ? "MCP call cancelled" : "MCP response timed out",
              {{{"id", id}}},
              {}});
}
} // namespace tool_dispatcher::native
