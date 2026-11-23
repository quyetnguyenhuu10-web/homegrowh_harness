#include "tool_call.publish.support_public.h"

#include "tool_call.h"
#include <native/error.shared_leaf.h>
#include <event_port>

#include <utility>

namespace tool_dispatcher::native
{
void publish_tool_events(const EventPortCapabilities& port, const HandledToolCall& handled, const nlohmann::json& origin,
                         const std::string& call_id)
{
    nlohmann::json call_data{{"call_id", call_id}, {"tool_call", handled.tool_call}};
    nlohmann::json result_data{{"call_id", call_id}, {"result", handled.result_message}};
    // Canonical tool identity accompanies the result independently of its
    // content. Display selection must never inspect model-facing text.
    result_data["tool_name"] = handled.tool_call.at("function").at("name");
    if (!origin.is_null())
    {
        call_data["origin"] = origin;
        result_data["origin"] = origin;
    }
    checked_port(port,
        event_port::Emit{"tool_dispatcher", event_port::Level::info, "tool_call", {}, std::move(call_data)});
    checked_port(port,
        event_port::Emit{"tool_dispatcher", event_port::Level::info, "tool_result", {}, std::move(result_data)});
}
} // namespace tool_dispatcher::native
