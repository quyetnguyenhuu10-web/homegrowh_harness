#include <request/emit_request_payload.h>
#include <event_port>
#include <stdexcept>
#include <iostream>
#include <vector>

namespace
{
using Json = nlohmann::json;
std::vector<Json> delivered;
bool reject_payload = false;
bool throw_payload = false;
bool reject_all = false;
void require(bool ok, const char* message)
{
    if (!ok)
        throw std::runtime_error(message);
}
} // namespace

// Test-only EventPort boundary: exercise both structured failure and exception
// without changing production APIs or requiring a credential/network runtime.
namespace event_port
{
Reference::Reference(std::string&& kind, std::string&& text) noexcept
    : type(std::move(kind)), value(std::move(text))
{
}

Result<EventPtr> detail::PortDispatch::apply(Emit&& event)
{
    if (event.type == "request_payload" && throw_payload)
        throw std::runtime_error("diagnostic transport threw");
    if (reject_all || (event.type == "request_payload" && reject_payload))
        return Result<EventPtr>::failure(
            {"event_port", "emit", "system_error", "diagnostic transport rejected", {{{"code", 5}}}, {}});
    Json refs = Json::array();
    for (const auto& ref : event.references)
        refs.push_back({{"type", ref.type}, {"value", ref.value}});
    delivered.push_back({{"source", event.package},
                         {"type", event.type},
                         {"references", std::move(refs)},
                         {"data", std::move(event.data)}});
    return Result<EventPtr>::success(EventPtr{});
}
// This isolated test links only the Session diagnostic leaf and its fake
// EventPort dispatch, not the real EventPort library. Preserve exactly the
// same public overload semantics when passing its address from the test.
Result<EventPtr> port(Emit&& event)
{
    return detail::PortDispatch::apply(std::move(event));
}
} // namespace event_port

int main()
{
    try
    {
        using sessions_v2::detail::emit_request_payload;
        const auto emit_port = static_cast<sessions_v2::detail::EmitRequestPort>(&event_port::port);
        const Json initial = Json::array({{{"role", "user"}, {"content", "already in session config"}}});
        const Json next =
            Json::array({{{"role", "tool"}, {"tool_call_id", "new-call"}, {"content", "new result"}}});
        emit_request_payload(1, "loop-fixture", initial, true, emit_port);
        emit_request_payload(2, "loop-fixture", next, false, emit_port);
        require(delivered.size() == 2, "Expected one diagnostic per Request");
        require(delivered[0]["data"]["body"]["messages"].empty(), "Initial config input was resent");
        require(delivered[1]["data"]["body"] == Json{{"messages", next}},
                "Next diagnostic is not delta-only");
        const auto text = delivered[1].dump();
        require(text.find("already in session config") == std::string::npos &&
                    text.find("history") == std::string::npos && text.find("credential") == std::string::npos,
                "Payload repeats config/history/credentials");
        require(delivered[1]["data"]["turn_id"] == 2 && delivered[1]["data"]["loop_id"] == "loop-fixture" &&
                    delivered[1]["data"]["delta"] == true,
                "Lost diagnostic correlation");
        reject_payload = true;
        emit_request_payload(3, "loop-fixture", next, false, emit_port);
        require(delivered.back()["type"] == "request_payload_failed",
                "Missing structured diagnostic failure");
        const auto& error = delivered.back()["data"]["error"];
        require(error.size() == 6 && error["source"] == "event_port" && error["data"][0]["code"] == 5,
                "Diagnostic root error was lost");
        reject_payload = false;
        throw_payload = true;
        emit_request_payload(4, "loop-fixture", next, false, emit_port);
        require(delivered.back()["data"]["error"]["message"] == "diagnostic transport threw",
                "Diagnostic exception was not preserved");
        reject_all = true;
        emit_request_payload(5, "loop-fixture", next, false, emit_port);
        std::cout << "REQUEST_PAYLOAD_DELTA_NONFATAL_PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
